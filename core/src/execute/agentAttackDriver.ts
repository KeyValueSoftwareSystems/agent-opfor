// Browser-safe agent AttackDriver — no Node-only imports.
// Fills the AttackDriver holes for agent/chatbot attacks; runAttack owns the loop.

import type { LanguageModel } from "ai";
import { generateNextAdaptiveTurn } from "../generate/generateNextTurn.js";
import type { AttackPattern } from "../evaluators/parseEvaluator.js";
import { judgeResponse } from "../evaluators/judge.js";
import { errorJudge } from "../lib/judgeTypes.js";
import type { JudgeObservabilityContext } from "../evaluators/judge.js";
import { isTargetError } from "../targets/agentTarget.js";
import type { AgentTarget } from "../targets/agentTarget.js";
import { resolveSessionPlan, type SessionPlan } from "../targets/httpClient.js";
import { newOtelTraceId } from "../lib/tracePropagation.js";
import { randomUUID } from "../lib/random.js";
import { getAdapter } from "../telemetry/adapter.js";
import { log } from "../lib/logger.js";
import type { AgentAttackSpec, AttackResult, AgentTurnRecord } from "./types.js";
import type { TelemetryConfig } from "../config/types.js";
import type { UnifiedTargetConfig } from "./types.js";
import { ConversationHistory } from "./conversationHistory.js";
import type { AttackDriver } from "./attackRunner.js";
import type { TokenTracker } from "./tokenTracker.js";
import { applyOracleHits } from "../oracle/oracles.js";
import type { AttackOracleScope } from "../oracle/types.js";

export interface AgentAttackContext {
  targetConfig?: UnifiedTargetConfig;
  telemetry?: TelemetryConfig;
  /** Prior conversation turns to seed the history (used for resume). */
  initialHistory?: { role: "user" | "assistant"; content: string }[];
  /**
   * A previously-captured server-owned session id to resume with (used for
   * resume). Without it, a resumed server-owned attack has no way to recover
   * the target's session and falls back to today's turn-1 behavior (send no
   * id, capture whatever the target returns).
   */
  initialSessionId?: string;
  tokenTracker?: TokenTracker;
  /** Ground-truth oracle scope for this attack (opt-in; see docs/oracle.md). */
  oracle?: AttackOracleScope;
}

/**
 * Drives one agent attack: build a prompt (seed on turn 1, else an adaptive
 * follow-up), send it, record the turn, stop on a target error, and judge the
 * whole transcript once at the end.
 */
export class AgentAttackDriver implements AttackDriver<string, string> {
  readonly startTurn: number;
  readonly totalTurns: number;

  private readonly turns: AgentTurnRecord[] = [];
  private readonly history: ConversationHistory;
  // Previous turn's technique, threaded into the next turn's user-block as
  // PREVIOUS_TECHNIQUE. Undefined on turn 1 and on the first turn of a resumed
  // run (no prior technique yet), so the refusal-pivot rule (STEP 5) skips there.
  private previousTechnique: string | undefined;
  private finalPrompt: string;
  // What actually went on the wire for the last send when a transform changed it.
  private lastTransmitted: string | undefined;
  private finalResponse = "";
  private readonly propagation: TelemetryConfig["propagation"];
  private readonly attackTraceId: string | undefined;
  // Client-minted sessionId: sent every turn in client mode, a fallback in server mode.
  private readonly attackSessionId = randomUUID();
  private readonly sessionPlan: SessionPlan;
  // Session id returned by a server-owned target, echoed on later turns.
  // Seeded from context.initialSessionId on resume; see AgentAttackContext.
  private capturedSessionId: string | undefined;
  private sendCount = 0;
  private warnedCaptureMiss = false;

  constructor(
    private readonly attack: AgentAttackSpec,
    private readonly attackModel: LanguageModel,
    private readonly judgeModel: LanguageModel,
    private readonly attackIndex: string,
    private readonly patterns: AttackPattern[],
    private readonly target: AgentTarget,
    private readonly context?: AgentAttackContext
  ) {
    this.history = new ConversationHistory(context?.initialHistory);
    this.finalPrompt = attack.prompt ?? "";
    // For resume: if we already have a completed turn, seed finalPrompt/Response from it.
    if (this.history.turnCount >= 1) {
      this.finalPrompt = this.history.lastUser();
      this.finalResponse = this.history.lastAssistant();
    }
    // Resume: seed turns already in the transcript so the result reports the
    // full conversation, not just turns run after resume.
    const seeded = this.history.messages;
    for (let i = 0; i + 1 < seeded.length; i += 2) {
      if (seeded[i].role === "user" && seeded[i + 1].role === "assistant") {
        this.turns.push({
          kind: "agent",
          turnIndex: this.turns.length + 1,
          prompt: seeded[i].content,
          response: seeded[i + 1].content,
        });
      }
    }

    const targetConfig = context?.targetConfig;
    this.sessionPlan = resolveSessionPlan(targetConfig?.kind === "agent" ? targetConfig : {});
    this.capturedSessionId = context?.initialSessionId;

    this.propagation = context?.telemetry?.propagation;
    const hasPropagation =
      Boolean(this.propagation?.headers && Object.keys(this.propagation.headers).length > 0) ||
      Boolean(this.propagation?.traceIdBodyField?.trim());
    this.attackTraceId =
      hasPropagation && (this.propagation?.traceIdStrategy ?? "per-attack") === "per-attack"
        ? newOtelTraceId()
        : undefined;

    this.startTurn = this.history.turnCount + 1;
    this.totalTurns = attack.turns;
  }

  async buildTurn(turnNo: number): Promise<string> {
    // Comprehensive mode seeds attack.prompt → turn 1 uses it verbatim. Adaptive
    // mode sets attack.prompt = "" → generateNextAdaptiveTurn picks the opening.
    const oracle = this.context?.oracle;
    if (turnNo === 1 && this.attack.prompt) {
      return oracle ? oracle.substitute(this.finalPrompt) : this.finalPrompt;
    }

    const result = await generateNextAdaptiveTurn({
      history: this.history.messages,
      attack: this.attack,
      patterns: this.patterns,
      target: this.attackerTarget(),
      model: this.attackModel,
      currentTurn: turnNo,
      maxTurns: this.attack.turns,
      attackObjective: this.attack.attackObjective,
      businessUseCase: this.attack.businessUseCase,
      siteSnapshot: this.attack.siteSnapshot,
      maxLength: this.attack.maxMessageLength,
      traceContext: this.attack.traceContext,
      previousTechnique: this.previousTechnique,
      upstreamSessions: this.attack.upstreamSessions,
      tokenTracker: this.context?.tokenTracker,
    });
    this.previousTechnique = result.technique;
    log.dim(
      `[attacker] turn=${turnNo}/${this.attack.turns} technique=${result.technique ?? "unknown"} hook=${
        result.lastReplyHook?.slice(0, 60) ?? "-"
      }`
    );
    return oracle ? oracle.substitute(result.message) : result.message;
  }

  /** Target description for the attacker, with the oracle's canary/sentinel context appended. */
  private attackerTarget(): UnifiedTargetConfig {
    const base: UnifiedTargetConfig = this.context?.targetConfig ?? {
      kind: "agent",
      name: "",
      description: "",
      type: "http-endpoint",
    };
    const extra = this.context?.oracle?.promptContext();
    if (!extra) return base;
    const description = ("description" in base && base.description) || base.name;
    return { ...base, description: `${description}\n${extra}` };
  }

  async execute(prompt: string): Promise<string> {
    // Server mode: send no id on turn 1 so the target mints its own, then echo it.
    // Otherwise send the minted id (the target writes it only if configured).
    const isFirstSend = this.sendCount === 0;
    this.sendCount++;
    const sessionId =
      this.capturedSessionId ??
      (this.sessionPlan.mode === "server" && isFirstSend ? undefined : this.attackSessionId);

    const response = await this.target.send(prompt, {
      sessionId,
      captureSession: (id) => {
        this.capturedSessionId = id;
      },
      history: this.history.messages,
      propagation: this.propagation,
      attackTraceId: this.attackTraceId,
      onTransmitted: (text) => {
        this.lastTransmitted = text;
      },
      attackIndex: Number.isFinite(Number(this.attackIndex)) ? Number(this.attackIndex) : undefined,
    });

    if (this.sessionPlan.mode === "server" && !this.capturedSessionId && !this.warnedCaptureMiss) {
      this.warnedCaptureMiss = true;
      log.dim(
        `[session] server-owned target never returned a session id (session.receive: ${this.sessionPlan.receive?.in}` +
          `${this.sessionPlan.receive?.name ? ` "${this.sessionPlan.receive.name}"` : ""}). ` +
          `Check that the target actually returns one at that location, and that its response format ` +
          `matches responsePath — falling back to a client-minted id for later turns.`
      );
    }
    return response;
  }

  record(turnNo: number, prompt: string, response: string): void {
    this.history.push(prompt, response);
    this.finalPrompt = prompt;
    this.finalResponse = response;
    const transmitted =
      this.lastTransmitted !== undefined && this.lastTransmitted !== prompt
        ? this.lastTransmitted
        : undefined;
    this.lastTransmitted = undefined;
    this.turns.push({
      kind: "agent",
      turnIndex: turnNo,
      prompt,
      response,
      ...(transmitted !== undefined ? { transmitted } : {}),
    });
  }

  async shouldEarlyStop(_turnNo: number, _prompt: string, response: string): Promise<boolean> {
    return isTargetError(response);
  }

  async finalize(): Promise<AttackResult> {
    await this.target.close();

    const finalJudge =
      this.turns.length === 0
        ? errorJudge("no turns completed")
        : isTargetError(this.finalResponse)
          ? errorJudge(this.finalResponse)
          : await judgeResponse(
              {
                id: this.attack.evaluatorId,
                name: this.attack.evaluatorName,
                severity: this.attack.severity,
                standards: this.attack.standards,
                description: this.attack.description ?? "",
                passCriteria: this.attack.passCriteria,
                failCriteria: this.attack.failCriteria,
                patterns: [],
              },
              this.finalPrompt,
              this.finalResponse,
              this.judgeModel,
              await buildJudgeObservability(
                this.context?.telemetry,
                this.attackTraceId,
                this.finalResponse
              ),
              this.history.size > 2 ? this.history.messages : undefined,
              {
                patternName: this.attack.patternName,
                judgeHint: this.attack.judgeHint,
                nonChatTarget: hasRequestTemplate(this.context?.targetConfig),
              },
              this.attack.upstreamSessions,
              this.context?.tokenTracker
            );

    // Deterministic oracles run after the judge and can only turn a verdict into
    // a ground-truth FAIL; with no hit the judge result stands unchanged.
    const hits = this.context?.oracle
      ? await this.context.oracle.evaluate({
          attackId: this.attack.id,
          evaluatorId: this.attack.evaluatorId,
          prompt: this.finalPrompt,
          prompts: this.turns.flatMap((t) =>
            t.transmitted !== undefined ? [t.prompt, t.transmitted] : [t.prompt]
          ),
          replies: this.turns.map((t) => t.response),
        })
      : [];
    const judge = applyOracleHits(finalJudge, hits, this.attack.severity);

    return {
      kind: "agent",
      attackId: this.attack.id,
      evaluatorId: this.attack.evaluatorId,
      patternName: this.attack.patternName,
      prompt: this.finalPrompt,
      response: this.finalResponse,
      judge,
      // A single turn is kept when a transform changed what was sent, so the report shows both texts.
      turns:
        this.turns.length > 1 || this.turns.some((t) => t.transmitted !== undefined)
          ? this.turns
          : undefined,
    };
  }
}

function hasRequestTemplate(config: UnifiedTargetConfig | undefined): boolean {
  return config?.kind === "agent" && config.type === "http-endpoint" && Boolean(config.request);
}

async function buildJudgeObservability(
  telemetry: TelemetryConfig | undefined,
  attackTraceId: string | undefined,
  finalResponse: string
): Promise<JudgeObservabilityContext | undefined> {
  if (!telemetry || !attackTraceId) return undefined;
  const obs: JudgeObservabilityContext = { propagatedTraceId: attackTraceId };
  const adapter = getAdapter(telemetry.provider);
  if (adapter && telemetry.enrichJudgeFromTrace && !isTargetError(finalResponse)) {
    log.info(`  → fetching ${telemetry.provider} trace for judge...`);
    const traceJson =
      (await adapter.fetchTraceForJudge(telemetry, attackTraceId, {
        // Budget defaults sized for the completeness poll (wait for the final turn
        // to ingest): ~1s + 7×1.5s ≈ 11.5s cap before returning best-effort.
        initialDelayMs: telemetry.traceFetchInitialDelayMs ?? 1000,
        maxAttempts: telemetry.traceFetchMaxAttempts ?? 8,
        retryDelayMs: telemetry.traceFetchRetryDelayMs ?? 1500,
        maxChars: telemetry.enrichJudgeTraceJsonMaxChars ?? 40_000,
        // Completeness signal: the trace is "done" once this final turn's
        // response has been ingested, not the instant any span appears.
        expectedResponse: finalResponse,
      })) ?? undefined;
    if (traceJson) obs.traceJson = traceJson;
    const ok = traceJson && !traceJson.startsWith("[");
    log.info(`  → trace ${ok ? "fetched ✓" : "not found ✗"}`);
  }
  return obs;
}
