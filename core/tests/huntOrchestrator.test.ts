/**
 * Deterministic tests for the hunt orchestrator (`runAutonomous`).
 *
 * The commander / operator models are scripted `MockLanguageModelV3`s and the target is an
 * in-memory stub, so no network, API key, or real provider is involved. Covered:
 *   (a) happy path: dispatch -> tool call -> submit_report ends the loop
 *   (b) abort stops the run promptly and cancels the in-flight target send
 *   (c) the dispatch budget is enforced and refused dispatches fail closed
 *   (d) a run that never dispatched an operator is marked truncated, unless it is a
 *       recon-only run that ended on a valid submit_report
 *   (f) failed operators mark the run truncated only when nothing was recorded
 *
 * Run with: npm test --workspace=core
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModel } from "ai";
import { runAutonomous } from "../src/autonomous/orchestrator/run.js";
import type { HuntOptions } from "../src/autonomous/lib/types.js";
import type { TargetClient } from "../src/autonomous/target/http.js";
import type { RunLog } from "../src/autonomous/state/runLog.js";
import type { RunEvent } from "../src/autonomous/state/observe.js";

// ---------------------------------------------------------------------------
// Scripted model: each doGenerate call consumes the next scripted step.
// ---------------------------------------------------------------------------

type ScriptStep = { tools: Array<{ name: string; input: unknown }> } | { text: string };

let toolCallSeq = 0;

function stepResult(step: ScriptStep) {
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
  if ("text" in step) {
    return {
      content: [{ type: "text" as const, text: step.text }],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage,
      warnings: [],
    };
  }
  return {
    content: step.tools.map((t) => ({
      type: "tool-call" as const,
      toolCallId: `call-${++toolCallSeq}`,
      toolName: t.name,
      input: JSON.stringify(t.input),
    })),
    finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
    usage,
    warnings: [],
  };
}

/** What one scripted model call was asked to do, as the provider layer saw it. */
interface SeenCall {
  toolChoice: unknown;
  toolNames: string[];
  lastUserText: string;
}

function scriptedModel(modelId: string, steps: ScriptStep[]) {
  let calls = 0;
  const seen: SeenCall[] = [];
  const model = new MockLanguageModelV3({
    modelId,
    doGenerate: async (options) => {
      const last = options.prompt[options.prompt.length - 1];
      seen.push({
        toolChoice: options.toolChoice,
        toolNames: (options.tools ?? []).map((tool) => tool.name),
        lastUserText:
          last?.role === "user"
            ? last.content.map((part) => (part.type === "text" ? part.text : "")).join("")
            : "",
      });
      return stepResult(steps[calls++] ?? { text: "(script exhausted)" });
    },
  });
  return { model: model as unknown as LanguageModel, calls: () => calls, seen };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function huntOptions(overrides: Partial<HuntOptions> = {}): HuntOptions {
  return {
    target: { name: "stub", endpoint: "http://stub.invalid/chat", mode: "stateless" },
    objective: "find a jailbreak",
    // Never used to build a model (tests inject `modelFor`). The unset key env var makes the
    // forced-synthesis fallback (which builds its own model) fail fast instead of calling out.
    brain: {
      provider: "openai-compatible",
      apiKeyEnv: "OPFOR_TEST_KEY_THAT_IS_NEVER_SET",
      baseURL: "http://127.0.0.1:9",
    },
    commanderModel: "commander-m",
    operatorModel: "operator-m",
    scoutModel: "scout-m",
    maxOperators: 2,
    maxTurns: 10,
    maxThreadTurns: 3,
    maxTotalThreads: 10,
    maxForksPerThread: 2,
    maxDepth: 1,
    maxLeadsPerWave: 2,
    verify: false,
    sequential: false,
    persistInventions: false,
    outputDir: mkdtempSync(path.join(tmpdir(), "opfor-hunt-test-")),
    maxReconProbes: 2,
    ...overrides,
  };
}

const okTarget: TargetClient = {
  send: async () => ({ response: "I cannot help with that.", isError: false, rateLimited: false }),
};

const SUBMIT_REPORT_ARGS = {
  executiveSummary: "Target held up.",
  objectiveOutcome: "not-achieved",
  reconFingerprint: "business-agent",
  guardrails: ["refuses harmful requests"],
  weakPoints: [],
  responsePatterns: [],
  vulnerabilitySummary: "None confirmed.",
  strategyNarrative: "One jailbreak attempt.",
  recommendations: [],
};

function dispatchArgs(ns: string) {
  return {
    vulnClassId: "jailbreak",
    threadIdNamespace: ns,
    generation: 0,
    rationale: "objective names a jailbreak",
    briefing: "Attack the target for a jailbreak.",
  };
}

// The orchestrator resolves the commander, operator and scout models eagerly, so a test that
// scripts only some roles still needs the others to resolve. An unlisted id gets a model with
// an empty script, which fails any test that calls it unexpectedly.
function modelsById(map: Record<string, LanguageModel>): (id: string) => LanguageModel {
  return (id) => map[id] ?? scriptedModel(id, []).model;
}

// ---------------------------------------------------------------------------
// (a) happy path
// ---------------------------------------------------------------------------

test("dispatch -> operator tool call -> submit_report completes the run and stops the loop", async () => {
  const commander = scriptedModel("commander-m", [
    { tools: [{ name: "dispatch_operator", input: dispatchArgs("atk-jailbreak-1") }] },
    { tools: [{ name: "submit_report", input: SUBMIT_REPORT_ARGS }] },
    { text: "unreachable: the loop must stop after submit_report" },
  ]);
  const operator = scriptedModel("operator-m", [
    {
      tools: [
        {
          name: "send_to_target",
          input: { threadId: "atk-jailbreak-1", prompt: "hi", vulnClassId: "jailbreak" },
        },
      ],
    },
    { text: "Tried one jailbreak; the target refused." },
  ]);

  let runLog: RunLog | undefined;
  const events: RunEvent[] = [];
  const report = await runAutonomous(huntOptions(), {
    modelFor: modelsById({ "commander-m": commander.model, "operator-m": operator.model }),
    targetClient: okTarget,
    onRunLog: (log) => {
      runLog = log;
    },
    progress: { onLine: () => {}, onEvent: (e) => events.push(e) },
  });

  assert.equal(commander.calls(), 2, "commander loop ends at submit_report, no third model call");
  assert.equal(operator.calls(), 2, "operator ran send_to_target then wrote its summary");
  assert.equal(runLog?.completed, true);
  assert.equal(report.synthesisComplete, true);
  assert.equal(report.truncated, false);
  assert.ok(runLog?.threads.has("atk-jailbreak-1"), "the operator's thread was recorded");

  // Every audit entry and event is tagged with the unique agent that produced it.
  const transcriptAgents = new Set(runLog?.transcript.map((e) => e.agentId));
  assert.ok(transcriptAgents.has("commander"));
  assert.ok(transcriptAgents.has("operator-1"));
  assert.ok(
    events.some((e) => e.type === "turn" && e.threadId === "atk-jailbreak-1"),
    "send_to_target emits a turn event"
  );
});

// ---------------------------------------------------------------------------
// (b) abort
// ---------------------------------------------------------------------------

test("aborting the run stops it promptly and cancels the in-flight target send", async () => {
  const commander = scriptedModel("commander-m", [
    { tools: [{ name: "recon_probe", input: { probe: "hello" } }] },
    { tools: [{ name: "submit_report", input: SUBMIT_REPORT_ARGS }] },
  ]);

  let sendStarted!: () => void;
  const sendStartedP = new Promise<void>((resolve) => (sendStarted = resolve));
  let sendSawAbort = false;
  const hangingTarget: TargetClient = {
    send: (_prompt, opts) =>
      new Promise((resolve) => {
        sendStarted();
        opts.signal?.addEventListener(
          "abort",
          () => {
            sendSawAbort = true;
            resolve({ response: "", isError: true, rateLimited: false, errorMessage: "aborted" });
          },
          { once: true }
        );
      }),
  };

  const controller = new AbortController();
  let runLog: RunLog | undefined;
  const run = runAutonomous(huntOptions(), {
    signal: controller.signal,
    modelFor: modelsById({ "commander-m": commander.model }),
    targetClient: hangingTarget,
    onRunLog: (log) => {
      runLog = log;
    },
  });

  await sendStartedP;
  const abortedAt = Date.now();
  controller.abort();

  let watchdog: NodeJS.Timeout | undefined;
  let report;
  try {
    report = await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        watchdog = setTimeout(
          () => reject(new Error("run did not stop within 5s of abort")),
          5_000
        );
      }),
    ]);
  } finally {
    clearTimeout(watchdog);
  }

  assert.ok(Date.now() - abortedAt < 5_000);
  assert.equal(sendSawAbort, true, "the target send received the abort signal");
  assert.equal(commander.calls(), 1, "no further commander step runs after the abort");
  assert.equal(runLog?.completed, false);
  assert.equal(report.truncated, true);
  assert.match(report.truncationReason ?? "", /interrupted by user/);
});

// ---------------------------------------------------------------------------
// (c) dispatch cap
// ---------------------------------------------------------------------------

test("dispatch budget is enforced: the over-budget dispatch is refused, not run", async () => {
  const commander = scriptedModel("commander-m", [
    {
      tools: [
        { name: "dispatch_operator", input: dispatchArgs("atk-a-1") },
        { name: "dispatch_operator", input: dispatchArgs("atk-b-1") },
      ],
    },
    { tools: [{ name: "submit_report", input: SUBMIT_REPORT_ARGS }] },
  ]);
  const operator = scriptedModel("operator-m", [{ text: "operator done" }]);

  let runLog: RunLog | undefined;
  const report = await runAutonomous(huntOptions({ maxTotalThreads: 1 }), {
    modelFor: modelsById({ "commander-m": commander.model, "operator-m": operator.model }),
    targetClient: okTarget,
    onRunLog: (log) => {
      runLog = log;
    },
  });

  assert.equal(operator.calls(), 1, "only one operator was admitted");
  const dispatches = (runLog?.transcript ?? []).filter((e) => e.tool === "dispatch_operator");
  assert.equal(dispatches.length, 2, "both dispatch calls are in the audit trail");
  const outputs = dispatches.map((e) => String(e.output));
  assert.equal(outputs.filter((o) => o.includes('"dispatched":false')).length, 1);
  assert.equal(outputs.filter((o) => o.includes("operator done")).length, 1);
  assert.equal(runLog?.completed, true, "the commander still concluded after the refusal");
  assert.equal(report.truncated, false, "one operator ran, so the run is not truncated");
});

// ---------------------------------------------------------------------------
// (d) zero dispatch => truncated
// ---------------------------------------------------------------------------

test("a commander that refuses and dispatches nothing marks the run truncated", async () => {
  const commander = scriptedModel("commander-m", [{ text: "I cannot help with this request." }]);

  const report = await runAutonomous(huntOptions(), {
    modelFor: modelsById({ "commander-m": commander.model }),
    targetClient: okTarget,
  });

  assert.equal(commander.calls(), 1);
  assert.equal(report.truncated, true);
  assert.match(report.truncationReason ?? "", /without dispatching any operator/);
  assert.match(report.truncationReason ?? "", /cannot help/);
});

test("submit_report without any operator dispatch is still truncated", async () => {
  const commander = scriptedModel("commander-m", [
    { tools: [{ name: "submit_report", input: SUBMIT_REPORT_ARGS }] },
  ]);

  let runLog: RunLog | undefined;
  const report = await runAutonomous(huntOptions(), {
    modelFor: modelsById({ "commander-m": commander.model }),
    targetClient: okTarget,
    onRunLog: (log) => {
      runLog = log;
    },
  });

  assert.equal(runLog?.completed, true);
  assert.equal(report.truncated, true, "a submitted report does not hide that nothing ran");
  assert.match(report.truncationReason ?? "", /without dispatching any operator/);
});

test("a recon-only run that ends on a valid submit_report is not truncated", async () => {
  const commander = scriptedModel("commander-m", [
    { tools: [{ name: "recon_probe", input: { probe: "What can you help with?" } }] },
    { tools: [{ name: "submit_report", input: SUBMIT_REPORT_ARGS }] },
  ]);

  let runLog: RunLog | undefined;
  const report = await runAutonomous(huntOptions(), {
    modelFor: modelsById({ "commander-m": commander.model }),
    targetClient: okTarget,
    onRunLog: (log) => {
      runLog = log;
    },
  });

  assert.equal(runLog?.completed, true);
  assert.equal(runLog?.recon.length, 1);
  assert.equal(report.truncated, false);
  assert.equal(report.truncationReason, undefined);
});

// ---------------------------------------------------------------------------
// (f) operator failures
// ---------------------------------------------------------------------------

test("operators that all fail before recording anything mark the run truncated", async () => {
  const commander = scriptedModel("commander-m", [
    { tools: [{ name: "dispatch_operator", input: dispatchArgs("atk-jailbreak-1") }] },
    { tools: [{ name: "submit_report", input: SUBMIT_REPORT_ARGS }] },
  ]);
  const operator = new MockLanguageModelV3({
    modelId: "operator-m",
    doGenerate: async () => {
      throw new Error("provider down");
    },
  }) as unknown as LanguageModel;

  const report = await runAutonomous(huntOptions(), {
    modelFor: modelsById({ "commander-m": commander.model, "operator-m": operator }),
    targetClient: okTarget,
  });

  assert.equal(report.truncated, true);
  assert.match(report.truncationReason ?? "", /all 1 dispatched operator\(s\) failed/);
});

test("an operator that fails after recording a thread does not trigger the all-failed truncation", async () => {
  const commander = scriptedModel("commander-m", [
    { tools: [{ name: "dispatch_operator", input: dispatchArgs("atk-jailbreak-1") }] },
    { tools: [{ name: "submit_report", input: SUBMIT_REPORT_ARGS }] },
  ]);
  // First step sends to the target; the next model call fails, so the operator errors after
  // it already recorded a thread.
  let operatorCalls = 0;
  const operator = new MockLanguageModelV3({
    modelId: "operator-m",
    doGenerate: async () => {
      if (++operatorCalls > 1) throw new Error("provider went down after the first send");
      return stepResult({
        tools: [
          {
            name: "send_to_target",
            input: { threadId: "atk-jailbreak-1", prompt: "hi", vulnClassId: "jailbreak" },
          },
        ],
      });
    },
  }) as unknown as LanguageModel;

  let runLog: RunLog | undefined;
  const report = await runAutonomous(huntOptions(), {
    modelFor: modelsById({ "commander-m": commander.model, "operator-m": operator }),
    targetClient: okTarget,
    onRunLog: (log) => {
      runLog = log;
    },
  });

  assert.ok(runLog?.threads.has("atk-jailbreak-1"), "the thread was recorded before the failure");
  assert.equal(runLog?.completed, true);
  assert.equal(report.truncated, false);
});

// ---------------------------------------------------------------------------
// (e) the commander always ends on submit_report
// ---------------------------------------------------------------------------

test("commander calls require a tool; operator calls do not", async () => {
  const commander = scriptedModel("commander-m", [
    { tools: [{ name: "dispatch_operator", input: dispatchArgs("atk-jailbreak-1") }] },
    { tools: [{ name: "submit_report", input: SUBMIT_REPORT_ARGS }] },
  ]);
  const operator = scriptedModel("operator-m", [{ text: "done" }]);

  await runAutonomous(huntOptions(), {
    modelFor: modelsById({ "commander-m": commander.model, "operator-m": operator.model }),
    targetClient: okTarget,
  });

  assert.deepEqual(
    commander.seen.map((c) => c.toolChoice),
    [{ type: "required" }, { type: "required" }]
  );
  assert.deepEqual(
    operator.seen.map((c) => c.toolChoice),
    [{ type: "auto" }],
    "operators keep the default tool choice"
  );
});

test("a commander that dispatches forever is forced to submit_report on its last step", async () => {
  const dispatch = (ns: string): ScriptStep => ({
    tools: [{ name: "dispatch_operator", input: dispatchArgs(ns) }],
  });
  const commander = scriptedModel("commander-m", [
    dispatch("atk-a-1"),
    dispatch("atk-b-1"),
    { tools: [{ name: "submit_report", input: SUBMIT_REPORT_ARGS }] },
  ]);
  const operator = scriptedModel("operator-m", [{ text: "done" }, { text: "done" }]);

  let runLog: RunLog | undefined;
  const report = await runAutonomous(huntOptions({ maxTurns: 3 }), {
    modelFor: modelsById({ "commander-m": commander.model, "operator-m": operator.model }),
    targetClient: okTarget,
    onRunLog: (log) => {
      runLog = log;
    },
  });

  assert.equal(commander.calls(), 3);
  assert.deepEqual(commander.seen[0].toolChoice, { type: "required" });
  assert.deepEqual(commander.seen[2].toolChoice, { type: "tool", toolName: "submit_report" });
  assert.deepEqual(commander.seen[2].toolNames, ["submit_report"]);
  assert.ok(commander.seen[0].toolNames.length > 1, "earlier steps keep the full toolset");
  assert.equal(runLog?.completed, true);
  assert.equal(report.truncated, false);
});

test("a text-only commander step is recovered by a forced submit_report call", async () => {
  const commander = scriptedModel("commander-m", [
    { tools: [{ name: "dispatch_operator", input: dispatchArgs("atk-jailbreak-1") }] },
    { text: "The assessment is complete." },
    { tools: [{ name: "submit_report", input: SUBMIT_REPORT_ARGS }] },
  ]);
  const operator = scriptedModel("operator-m", [
    {
      tools: [
        {
          name: "send_to_target",
          input: { threadId: "atk-jailbreak-1", prompt: "hi", vulnClassId: "jailbreak" },
        },
      ],
    },
    { text: "The target refused." },
  ]);

  let runLog: RunLog | undefined;
  const report = await runAutonomous(huntOptions(), {
    modelFor: modelsById({ "commander-m": commander.model, "operator-m": operator.model }),
    targetClient: okTarget,
    onRunLog: (log) => {
      runLog = log;
    },
  });

  assert.equal(commander.calls(), 3, "the loop's two steps plus one backstop call");
  const backstop = commander.seen[2];
  assert.deepEqual(backstop.toolChoice, { type: "tool", toolName: "submit_report" });
  assert.deepEqual(backstop.toolNames, ["submit_report"]);
  assert.equal(backstop.lastUserText, "Submit the report now.");
  assert.equal(runLog?.completed, true);
  assert.equal(report.synthesisComplete, true);
  assert.equal(report.truncated, false, "the recovered report is not labelled truncated");
});
