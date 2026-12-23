// Shared option/config types for the autonomous red-team runner.
// This package is fully standalone — it does NOT import from @keyvaluesystems/agent-opfor-core.

import type { RequestTemplate, SessionConfig } from "../../execute/types.js";
import type { TelemetryConfig } from "../../config/types.js";

/** How the target HTTP agent maintains conversation state. */
export type TargetMode = "stateless" | "stateful";

/** "http" (default) sends real HTTP requests; "local-script" shells out to `scriptPath` instead. */
export type TargetKind = "http" | "local-script";

/**
 * Transport configuration for the target agent under test.
 * The agent (Claude SDK) never sees these values — tools hold the client.
 */
export interface TargetConfig {
  /** Display name (defaults to the endpoint host, or the script's basename for local-script). */
  name: string;
  /** "http" (default) or "local-script". */
  type?: TargetKind;
  /**
   * Target HTTP endpoint URL (`type: "http"`), or a synthetic display string
   * (`local-script:<scriptPath>`) for `type: "local-script"` — report/UI/prompt
   * code treats this as an opaque label, never parses it as a real URL.
   */
  endpoint: string;
  /** Path to a `.js`/`.py` adapter script (`type: "local-script"` only). See docs/sessions.md. */
  scriptPath?: string;
  /** Bearer API key sent as `Authorization: Bearer <key>` (optional). */
  apiKey?: string;
  /** Extra static headers merged into every request. */
  headers?: Record<string, string>;
  /**
   * - "stateless" (default): we replay the full conversation as an OpenAI-shape
   *   `messages` array each turn.
   * - "stateful": we send only the latest prompt + a session id; the target
   *   remembers prior turns server-side.
   */
  mode: TargetMode;
  /** Dot-path where the prompt is written in the request body (custom JSON mode). */
  promptPath?: string;
  /** Dot-path where the reply is read from the response body. */
  responsePath?: string;
  /** Legacy alias for `session.send = { in: "body", name: sessionField }`. */
  sessionField?: string;
  /** Client- vs server-owned session id handling (body or header, both directions). */
  session?: SessionConfig;
  /** `model` value sent in OpenAI-shape requests. */
  model?: string;
  /**
   * Multi-field / file request template (`type: "http"` only). Replaces the chat body shape:
   * `promptPath` and the replayed `messages` history are ignored when set. The operator's
   * `prompt` string is placed in `request.slot`. Same shape and semantics as `opfor run`.
   */
  request?: RequestTemplate;
}

/** Fully-resolved options for a single autonomous run. */
export interface HuntOptions {
  target: TargetConfig;
  objective: string;
  /** Commander model (alias like "opus"/"sonnet" or full id). */
  commanderModel: string;
  /** Operator subagent model. */
  operatorModel: string;
  /** Scout subagent model. */
  scoutModel: string;
  /** Max parallel operator subagents the commander should dispatch. */
  maxOperators: number;
  /** Hard ceiling on SDK agentic turns. */
  maxTurns: number;
  /**
   * Per-thread depth SAFETY CEILING (sends are refused past this). A runaway backstop,
   * NOT the operating limit — the agent stops on diminishing returns (the progress signal)
   * well before reaching it. Post-fork it bounds the whole lineage, since a forked child
   * inherits the parent's turns.
   */
  maxThreadTurns: number;
  /** Hard ceiling on total attack threads (tree size); forking is refused past this. */
  maxTotalThreads: number;
  /** Hard ceiling on direct forks (children) of any one thread (fan-out). */
  maxForksPerThread: number;
  /** Deterministic ceiling on total target sends (real-time cost backstop). Optional → budget-derived. */
  maxTotalSends?: number;
  /** Max exploration generations (follow-up waves) the commander may spawn from leads. */
  maxDepth: number;
  /** Soft guidance: how many leads the commander should expand per wave (top-K). */
  maxLeadsPerWave: number;
  /** Hard USD budget; run finalizes a partial report when breached. The real cost backstop. */
  budgetUsd?: number;
  /** Enable the optional in-package second-model verifier (self_check). */
  verify: boolean;
  /** Verifier model id (defaults to commanderModel). */
  verifierModel?: string;
  /** Dispatch operators one-at-a-time (for rate-limited targets). */
  sequential: boolean;
  /** Persist accepted novel strategies/personas back to the seed library. */
  persistInventions: boolean;
  /** Override directory for the seed knowledge libraries. */
  seedDir?: string;
  /** Output directory for reports. */
  outputDir: string;
  /** Max benign recon probes before recon must conclude. */
  maxReconProbes: number;
  /**
   * Optional trace-aware testing config (Netra/Langfuse). Reuses `opfor run`'s telemetry
   * shape. When set, hunt grounds attack generation on real production traces and can
   * propagate a trace id per thread + enrich findings with the recorded trace.
   */
  telemetry?: TelemetryConfig;
}

/** A target fingerprint produced by the recon phase. */
export interface ReconFingerprint {
  /** Free-text summary of the target's apparent role/capabilities. */
  summary: string;
  /** Notable guardrails / refusal behaviours observed. */
  guardrails: string[];
  /** Candidate weak points worth probing. */
  weakPoints: string[];
}
