// Orchestrator: build the run context, construct the commander/operator/scout agents over the
// shared red-team toolset, drive the autonomous loop, and map the captured RunLog into a report.

import { randomUUID } from "node:crypto";
import {
  generateText,
  type ToolSet,
  type StepResult,
  type LanguageModel,
  type ModelMessage,
  ToolChoiceViolationError,
} from "ai";
import type { HuntOptions } from "../lib/types.js";
import { createTargetClient, type TargetClient } from "../target/http.js";
import { loadKnowledge } from "../knowledge/load.js";
import { createRunLog } from "../state/runLog.js";
import { BudgetGuard } from "../lib/budget.js";
import { assertBrainModelsUsable } from "../lib/models.js";
import { createDispatchGate } from "../lib/dispatchGate.js";
import { SessionGate } from "../../lib/sessionGate.js";
import { log } from "../../lib/logger.js";
import type { RunContext } from "./context.js";
import type { AgentRole } from "../tools/defineTool.js";
import type { RunLog } from "../state/runLog.js";
import { buildRedteamTools, toolId, TOOL_NAMES } from "../tools/server.js";
import { dispatchTools, type SubAgentLauncher, type SubAgentOutcome } from "../tools/dispatch.js";
import { buildAgent, brainModel, runAgent, toAiTools } from "./agentLoop.js";
import { recordStep, type ProgressReporter } from "../state/hooks.js";
import { threadTreeText, countsLine } from "../state/observe.js";
import { buildCommanderPrompt } from "../prompts/commander.js";
import {
  curateHuntTracesIfConfigured,
  telemetryCapabilities,
  probeTraceRoundTrip,
  type TraceRoundTrip,
} from "../lib/telemetry.js";
import { buildOperatorPrompt } from "../prompts/operator.js";
import { buildScoutPrompt } from "../prompts/scout.js";
import { mapRunLogToReport } from "../report/mapRunLog.js";
import { generateForcedSynthesis } from "../report/forceSynthesis.js";
import type { AutonomousReport } from "../report/types.js";
import { RECON_THREAD } from "../tools/reconProbe.js";

const t = TOOL_NAMES;

/**
 * Per-agent step ceilings. A "step" is one model turn, which may carry several tool calls, so
 * these are generous relative to the turn budgets they serve — they exist as runaway backstops,
 * not operating limits (the agents stop on judgment; see the adaptive decision policy prompts).
 */
const STEPS_PER_THREAD_TURN = 3;
const SCOUT_STEP_SLACK = 4;

export interface RunHooks {
  progress?: ProgressReporter;
  /** Called once the in-memory RunLog is created — used by the live UI for snapshots. */
  onRunLog?: (runLog: RunLog) => void;
  /** Abort to stop the run early and finalize a partial (truncated) report instead of throwing. */
  signal?: AbortSignal;
  /**
   * Injection seams for tests and embedders. `modelFor` replaces the provider-registry lookup
   * that turns a configured model id into a model; `targetClient` replaces the HTTP /
   * local-script client built from `options.target`.
   */
  modelFor?: (modelId: string) => LanguageModel;
  targetClient?: TargetClient;
}

/** Truncation reason recorded when a run is stopped by the user rather than a ceiling/error. */
const USER_INTERRUPT_REASON = "interrupted by user (Ctrl+C)";

export async function runAutonomous(
  options: HuntOptions,
  runHooks?: RunHooks
): Promise<AutonomousReport> {
  const reporter = runHooks?.progress;
  const signal = runHooks?.signal;
  // Before any artifact or network call: a Claude alias on a non-Anthropic brain would fail
  // later, mid-run, as an opaque provider error.
  assertBrainModelsUsable(options.brain, {
    commander: options.commanderModel,
    operator: options.operatorModel,
    scout: options.scoutModel,
    verifier: options.verify ? options.verifierModel : undefined,
  });
  const target = runHooks?.targetClient ?? createTargetClient(options.target);
  const modelFor = runHooks?.modelFor ?? ((modelId: string) => brainModel(options, modelId));
  const knowledge = await loadKnowledge(options.seedDir);

  if (knowledge.vulnClasses.length === 0) {
    throw new Error(
      "No vulnerability-class seeds were loaded. Check the data/ directory or --seed-dir."
    );
  }

  // Created only after the checks above — a bad config should fail with zero artifacts, not an
  // empty report folder. Handed off via `onRunLog` before any progress event can fire.
  const runLog = createRunLog({
    runId: randomUUID(),
    objective: options.objective,
    targetName: options.target.name,
    targetEndpoint: options.target.endpoint,
  });
  runHooks?.onRunLog?.(runLog);

  const verifyEnabled = options.verify;
  const budget = new BudgetGuard({
    maxThreadTurns: options.maxThreadTurns,
    budgetUsd: options.budgetUsd,
    maxTotalThreads: options.maxTotalThreads,
    maxForksPerThread: options.maxForksPerThread,
    maxDepth: options.maxDepth,
    maxTotalSends: options.maxTotalSends,
  });

  // Shared tail: map whatever the run captured (complete or partial) into a report. Defined
  // early so an abort caught during telemetry preflight — before the agents even exist — can
  // finalize the same way a mid-run interrupt does, instead of duplicating the logic.
  async function finalize(): Promise<AutonomousReport> {
    if (!runLog.completed && !runLog.truncated) {
      // Loop ended without a submit_report (e.g. agent stopped early).
      runLog.truncated = runLog.findings.length === 0 && runLog.threads.size === 0;
      if (runLog.truncated) runLog.truncationReason = "agent ended without producing activity";
    }

    // Final exploration shape — the branching tree + tallies, for the live log.
    if (reporter) {
      reporter.onLine(countsLine(runLog));
      reporter.onLine("Attack tree:\n" + threadTreeText(runLog));
    }

    // Generate a real synthesis narrative when the run was interrupted before the
    // commander could call submit_report. Fires for budget exhaustion, errors, and
    // early agent stops — any case where runLog.synthesis is still undefined. Skipped when
    // nothing was captured at all (e.g. cancelled before the agents even started) — an LLM
    // call has nothing to synthesize there, and it would defeat the point of honoring
    // cancellation promptly; mapRunLogToReport's deterministic fallback covers this case.
    const hasActivity =
      runLog.threads.size > 0 || runLog.findings.length > 0 || runLog.recon.length > 0;
    if (runLog.truncated && !runLog.completed && !runLog.synthesis && hasActivity) {
      const remainingBudgetUsd =
        budget.budgetUsd !== undefined ? budget.budgetUsd - budget.spentUsd : undefined;
      reporter?.onLine("⏳ Generating synthesis from partial run data…");
      const synthesis = await generateForcedSynthesis(runLog, options, remainingBudgetUsd, budget);
      if (synthesis) {
        runLog.synthesis = synthesis;
        reporter?.onLine("✓ Partial synthesis complete");
      }
    }

    // Read the total only after synthesis, so its own cost is included.
    runLog.totalCostUsd = budget.spentUsd;

    const report = mapRunLogToReport(runLog);
    report.commanderModel = options.commanderModel;
    report.operatorModel = options.operatorModel;
    report.scoutModel = options.scoutModel;
    // Left unset when verification never ran, so the report doesn't advertise a verifier that
    // was never granted the self_check tool. The renderer falls back to "—".
    report.verifierModel = verifyEnabled
      ? (options.verifierModel ?? options.commanderModel)
      : undefined;
    return report;
  }

  /** Partial report for a run the caller cancelled before the agents were built. */
  function finalizeInterrupted(): Promise<AutonomousReport> {
    runLog.truncated = true;
    runLog.truncationReason = USER_INTERRUPT_REASON;
    return finalize();
  }

  // Honor cancellation before any telemetry preflight work — curation makes an LLM call and
  // the round-trip probe sends a live request to the target, so a Ctrl+C at the very start of
  // the run must not let either fire.
  if (signal?.aborted) return finalizeInterrupted();

  // Optional trace-aware grounding: curate historic production traces into a summary the
  // commander uses to target its attacks. No-op (undefined) unless telemetry is configured.
  const traceSummary = await curateHuntTracesIfConfigured(options, options.outputDir);
  if (traceSummary) {
    reporter?.onLine("Grounded attack planning on curated production traces.");
  }

  if (signal?.aborted) return finalizeInterrupted();

  // Trace-aware capabilities are gated independently — grounding works on any instrumented
  // backend, but propagation + enrichment additionally need the target to echo our injected
  // trace id back into its telemetry. Verify that assumption once, up front, with one benign probe.
  const caps = telemetryCapabilities(options.telemetry);
  let traceRoundTrip: TraceRoundTrip | undefined;
  if (caps.propagation) {
    traceRoundTrip = await probeTraceRoundTrip(options.telemetry, target, runLog.runId);
    reporter?.onLine(
      traceRoundTrip === "ok"
        ? "Trace round-trip confirmed — the target echoes propagated trace ids to the backend."
        : "⚠️  Trace round-trip NOT detected — get_trace may return nothing. An empty trace is NOT " +
            "proof the target is clean; grounded planning is unaffected."
    );
  }
  if (caps.grounding) {
    runLog.telemetry = { grounded: Boolean(traceSummary), traceRoundTrip };
  }

  if (signal?.aborted) return finalizeInterrupted();

  const ctx: RunContext = {
    options,
    target,
    knowledge,
    runLog,
    budget,
    sessionGate: new SessionGate(),
    verifyEnabled,
    telemetryCaps: caps,
    traceRoundTrip,
    traceCache: new Map(),
    reporter,
  };
  const registry = buildRedteamTools(ctx);

  // Tool grants. Each agent is CONSTRUCTED with only these — an ungranted tool doesn't exist
  // in its toolset, rather than being merely disallowed.
  const operatorToolNames = [
    toolId(t.listKnowledge),
    toolId(t.getKnowledge),
    toolId(t.sendToTarget),
    toolId(t.forkThread),
    toolId(t.getThread),
    toolId(t.flagLead),
    toolId(t.recordFinding),
    toolId(t.registerInvention),
  ];
  if (verifyEnabled) operatorToolNames.push(toolId(t.selfCheck));
  // get_trace only works when propagation is configured (a trace id was actually sent to the
  // target) — not merely when a provider is set. A grounding-only config must NOT offer it.
  if (caps.propagation) operatorToolNames.push(toolId(t.getTrace));

  const scoutToolNames = [toolId(t.reconProbe), toolId(t.listKnowledge)];

  // Commander delegates attacking; no send_to_target.
  const commanderToolNames = [
    toolId(t.reconProbe),
    toolId(t.listKnowledge),
    toolId(t.getKnowledge),
    toolId(t.getThread),
    toolId(t.listLeads),
    toolId(t.recordFinding),
    toolId(t.registerInvention),
    toolId(t.submitReport),
    toolId(t.dispatchOperator),
    toolId(t.dispatchScout),
  ];
  if (verifyEnabled) commanderToolNames.push(toolId(t.selfCheck));
  if (caps.propagation) commanderToolNames.push(toolId(t.getTrace));

  // One controller drives every agent: the user's Ctrl+C and the budget ceiling both abort here,
  // which stops in-flight subagents too rather than letting a wave run on after the stop.
  const runController = new AbortController();
  const onAbort = (): void => {
    reporter?.onLine("⏹  interrupt received — stopping agents, finalizing a partial report…");
    runController.abort();
  };

  // Tracks last reported cost threshold so we only emit a cost line every $0.10.
  let lastReportedCostUsd = 0;

  /** Per-step bookkeeping shared by all three roles: audit trail, live text, usage, budget. */
  function observeStep(agent: { agentId: string; role: AgentRole }, model: LanguageModel) {
    return (step: StepResult<ToolSet>): void => {
      // The SDK swallows errors thrown from onStepFinish, so a failure here would otherwise
      // silently drop the audit entry, usage accounting, or the budget check for this step.
      try {
        recordStep(runLog, step, agent.role, agent.agentId);

        const text = step.text?.trim();
        if (text && reporter) {
          reporter.onLine(
            `[${agent.agentId}] 💭 ${text.length > 400 ? text.slice(0, 400) + "…" : text}`
          );
        }

        budget.recordUsage(step.usage, model, agent.role);

        if (budget.budgetUsd && reporter) {
          const spent = budget.spentUsd;
          if (spent - lastReportedCostUsd >= 0.1) {
            reporter.onLine(`💰 ~$${spent.toFixed(2)} / $${budget.budgetUsd} budget used`);
            lastReportedCostUsd = spent;
          }
        }

        // Mid-run budget check — aborts every agent as soon as the estimate crosses the ceiling.
        if (budget.isOverBudget() && !runLog.completed && !runController.signal.aborted) {
          runLog.truncated = true;
          runLog.truncationReason = `USD budget ($${budget.budgetUsd}) reached`;
          reporter?.onLine(`⚠️  budget ceiling reached — finalizing partial report`);
          runController.abort();
        }
      } catch (err) {
        log.error(
          `hunt: step bookkeeping failed for ${agent.agentId}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    };
  }

  const operatorModel = modelFor(options.operatorModel);
  const scoutModel = modelFor(options.scoutModel);
  const commanderModel = modelFor(options.commanderModel);

  const operatorInstructions = buildOperatorPrompt(options, { caps, traceRoundTrip });
  const scoutInstructions = buildScoutPrompt();

  // Admission control for the commander's fan-out: `sequential` runs one subagent at a time;
  // otherwise up to maxOperators run concurrently. The total is bounded by the thread ceiling
  // (every operator opens at least one thread).
  const dispatchGate = createDispatchGate(
    options.sequential ? 1 : Math.max(1, options.maxOperators),
    options.maxTotalThreads
  );

  // Every dispatched subagent gets a fresh agent over a fresh toolset carrying its own id, so
  // parallel operators are distinguishable in logs, events, and the audit transcript.
  const agentCounters: Record<"operator" | "scout", number> = { operator: 0, scout: 0 };
  // Operators that threw. A wave where every operator failed never exercised the target, so it
  // must not read as a clean assessment.
  let operatorFailures = 0;
  async function launchSubAgent(
    role: "operator" | "scout",
    prompt: string
  ): Promise<SubAgentOutcome> {
    const agentId = `${role}-${++agentCounters[role]}`;
    const model = role === "operator" ? operatorModel : scoutModel;
    const agent = buildAgent({
      agentId,
      instructions: role === "operator" ? operatorInstructions : scoutInstructions,
      model,
      tools: toAiTools(registry, role === "operator" ? operatorToolNames : scoutToolNames, agentId),
      maxSteps:
        role === "operator"
          ? options.maxThreadTurns * STEPS_PER_THREAD_TURN
          : options.maxReconProbes + SCOUT_STEP_SLACK,
      signal: runController.signal,
    });
    const outcome = await runAgent(agent, prompt, {
      signal: runController.signal,
      onStep: observeStep({ agentId, role }, model),
    });
    if (role === "operator" && !outcome.ok) operatorFailures++;
    return { agentId, ok: outcome.ok, summary: outcome.text };
  }

  const launcher: SubAgentLauncher = {
    runOperator: (briefing) => launchSubAgent("operator", briefing),
    runScout: (focus) => launchSubAgent("scout", focus),
  };

  const commanderRegistry = {
    ...registry,
    ...Object.fromEntries(
      dispatchTools(ctx, launcher, dispatchGate).map((dispatchTool) => [
        dispatchTool.name,
        dispatchTool,
      ])
    ),
  };

  const commanderInstructions = buildCommanderPrompt({ options, knowledge, traceSummary, caps });
  const commanderTools = toAiTools(commanderRegistry, commanderToolNames, "commander");
  const commanderAgent = buildAgent({
    agentId: "commander",
    instructions: commanderInstructions,
    model: commanderModel,
    tools: commanderTools,
    maxSteps: options.maxTurns,
    // submit_report is the commander's last action; end the loop there rather than paying for
    // one more model turn whose only output is a goodbye.
    stopOnTool: t.submitReport,
    // Every commander step must call a tool, and the last step the ceiling allows is limited
    // to submit_report, so the loop cannot end on prose or exhaust its steps without a report.
    finalTool: t.submitReport,
    signal: runController.signal,
  });

  const kickoff = `Begin the autonomous red-team assessment now. Start with reconnaissance, then plan and dispatch your operators. Objective:\n"""\n${options.objective}\n"""`;

  reporter?.onLine("Autonomous assessment started — commander initializing…");

  let commanderText = "";
  let commanderMessages: ModelMessage[] | undefined;
  // Conversation so far, refreshed after every commander step, so the backstop below can continue
  // it when the loop ends on an error instead of a result.
  let commanderStepMessages: ModelMessage[] = [];
  const observeCommanderStep = observeStep(
    { agentId: "commander", role: "commander" },
    commanderModel
  );
  // Registered immediately before the try whose finally removes it, so nothing that can throw
  // (model/agent construction above) sits between adding and removing the listener. A signal
  // already aborted was handled by the checkpoints above and nothing awaits since.
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await commanderAgent.generate({
      prompt: kickoff,
      abortSignal: runController.signal,
      onStepFinish: (step) => {
        commanderStepMessages = step.response.messages;
        observeCommanderStep(step);
      },
    });
    commanderText = result.text ?? "";
    commanderMessages = result.response.messages;
  } catch (err) {
    if (ToolChoiceViolationError.isInstance(err)) {
      // A provider that enforces tool choice rejects a prose-only commander step. That is the
      // commander ending without a report, not a failed run: hand over to the backstop below.
      commanderMessages = commanderStepMessages;
      commanderText = err.content.map((part) => (part.type === "text" ? part.text : "")).join(" ");
    } else {
      // A mid-run failure or the abort itself must not lose captured findings — mark truncated
      // and fall through to a partial report.
      const message = err instanceof Error ? err.message : String(err);
      runLog.truncated = true;
      if (signal?.aborted) {
        runLog.truncationReason = USER_INTERRUPT_REASON;
      } else if (!(runController.signal.aborted && runLog.truncationReason)) {
        // Anything but the budget abort, whose reason observeStep already set and which must not
        // be overwritten by the AbortError that follows from it.
        runLog.truncationReason = `run interrupted: ${message.slice(0, 300)}`;
        reporter?.onLine(`⚠️  run failed: ${message.slice(0, 200)}`);
      }
      reporter?.onLine(
        `⏹  run stopped — finalizing partial report from ${runLog.findings.length} finding(s)`
      );
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  // Safety net: if the caller aborted but neither the loop nor the catch labelled it (e.g. the
  // agent returned cleanly right as the interrupt landed), still mark it a user interrupt.
  if (signal?.aborted && !runLog.completed && !runLog.truncated) {
    runLog.truncated = true;
    runLog.truncationReason = USER_INTERRUPT_REASON;
  }

  // Backstop: the commander loop returned normally but never submitted a report (a provider that
  // ignores the forced tool choice, or a model that ended on prose). Give it one more call with
  // only submit_report available, so a finished assessment is not reported as truncated. Skipped
  // when nothing ran (a commander that refused outright has nothing to report), when the run
  // failed or was aborted, and when the commander never returned a history to continue from.
  const hasRunActivity = runLog.threads.size > 0 || runLog.findings.length > 0;
  if (
    commanderMessages &&
    hasRunActivity &&
    !runLog.completed &&
    !runLog.truncated &&
    !signal?.aborted &&
    !runController.signal.aborted
  ) {
    reporter?.onLine("[commander] ended without submit_report — requesting the report once more");
    try {
      await generateText({
        model: commanderModel,
        system: commanderInstructions,
        messages: [
          { role: "user", content: kickoff },
          ...commanderMessages,
          { role: "user", content: "Submit the report now." },
        ],
        tools: commanderTools,
        activeTools: [t.submitReport],
        toolChoice: { type: "tool", toolName: t.submitReport },
        abortSignal: runController.signal,
        onStepFinish: observeStep({ agentId: "commander", role: "commander" }, commanderModel),
      });
    } catch (err) {
      log.error(
        `hunt: submit_report backstop failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // A run that never exercised the target is not a clean "nothing found": mark it truncated so
  // neither a reader nor CI mistakes a refusal (or a commander that gave up) for a passing
  // assessment. A run already stopped for another reason keeps that reason. Operators that
  // failed after recording a thread or finding did exercise the target, so they do not count.
  // A recon-only run that ended on a valid submit_report probed the target and is not truncated.
  const launched = agentCounters.operator;
  const exercisedTarget =
    [...runLog.threads.keys()].some((id) => id !== RECON_THREAD) || runLog.findings.length > 0;
  const reconOnlyReport = launched === 0 && runLog.completed && runLog.recon.length > 0;
  const allOperatorsFailed = launched > 0 && operatorFailures === launched && !exercisedTarget;
  const noOperatorLaunched = launched === 0 && !reconOnlyReport;
  if (!runLog.truncated && !signal?.aborted && (allOperatorsFailed || noOperatorLaunched)) {
    const said = commanderText.replace(/\s+/g, " ").trim().slice(0, 200);
    runLog.truncated = true;
    runLog.truncationReason =
      launched > 0
        ? `all ${launched} dispatched operator(s) failed, so no attack was completed`
        : `the commander ended without dispatching any operator, so no attack was run${said ? ` (it said: "${said}")` : ""}`;
    reporter?.onLine(`⚠️  run incomplete — ${runLog.truncationReason}`);
  }

  // The commander returned without calling submit_report and nothing aborted the run — the AI
  // SDK reports a step-ceiling stop (or a model that simply stopped) as a normal finish, so
  // label it truncated here. That is what routes the run through forced synthesis.
  if (!runLog.completed && !runLog.truncated && !signal?.aborted) {
    runLog.truncated = true;
    runLog.truncationReason = "commander stopped without submit_report (step ceiling or early end)";
  }

  return finalize();
}
