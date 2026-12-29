import type { LlmConfig, TelemetryConfig } from "../config/types.js";
import type { JudgeResult } from "../run/types.js";
import type { ModelTokenUsage } from "./tokenTracker.js";
import type { RunCost } from "../pricing/types.js";
import type { REQUEST_CARRIERS } from "../targets/requestCarriers.js";
import type { OracleConfig, OracleSummary, TargetIdentity } from "../oracle/types.js";

export type Effort = "adaptive" | "comprehensive";

// ---------------------------------------------------------------------------
// Target configs
// ---------------------------------------------------------------------------

export type SessionReceiveConfig =
  | { in: "body" | "header"; name: string }
  | { in: "set-cookie"; name?: string };

export interface SessionConfig {
  /** Where the session id is written into a request. */
  send: { in: "body" | "header"; name: string };
  /**
   * Where a server-returned session id is read from a response. Its presence
   * means server-owned mode: turn 1 sends no id, the returned id is captured
   * here and echoed on later turns via `send`.
   */
  receive?: SessionReceiveConfig;
}

/** How the attack text is embedded in a file part (`request.slot.as: "file"`). */
export type RequestCarrier = (typeof REQUEST_CARRIERS)[number];

/** One place in the request that receives the attack text. */
export interface RequestSlot {
  /** Field or part name. For `contentType: "json"` a dot-path (e.g. `input.message`). */
  name: string;
  /** `"file"` sends a multipart file part (`contentType: "multipart"` only). */
  as: "field" | "file";
  /** File name for `as: "file"`. Default `attachment.<ext of carrier>`. */
  filename?: string;
  /** MIME type for `as: "file"`. Default from the carrier. */
  mimeType?: string;
  /** How the text is embedded in the file for `as: "file"`. Default `"txt"`. */
  carrier?: RequestCarrier;
}

/**
 * Request template for `http-endpoint` targets that take multi-field or file
 * input instead of a chat message. When absent, the chat request shapes
 * (`requestFormat` / `promptPath`) apply unchanged.
 */
export interface RequestTemplate {
  contentType: "json" | "multipart" | "form";
  /** Static extra fields sent on every request. Values support `${ENV}` expansion. */
  fields?: Record<string, string>;
  /** Where the attack text goes (one primary slot). Exactly one of `slot` / `slots` is set. */
  slot?: RequestSlot;
  /** Per-field injection: the same attack text goes into EVERY listed slot. Excludes `slot`. */
  slots?: RequestSlot[];
  /** Dot-path into the JSON response. Overrides `target.responsePath`. */
  responsePath?: string;
  /** Request timeout in milliseconds. Default 60000. */
  timeoutMs?: number;
}

// --- target auth types (phase 2) ---
/** Every secret is read from an env var by name; config files never hold a secret value. */
export type TargetAuthConfig =
  | { type: "bearer"; env: string }
  | { type: "basic"; usernameEnv: string; passwordEnv: string }
  | { type: "header"; name: string; env: string }
  | {
      type: "oauth2-client-credentials";
      /** http(s) token endpoint. */
      tokenUrl: string;
      clientIdEnv: string;
      clientSecretEnv: string;
      scope?: string;
      audience?: string;
    };
// --- end target auth types ---

export interface AgentTargetConfig {
  kind: "agent";
  name: string;
  description: string;
  type: "http-endpoint" | "local-script";
  endpoint?: string;
  requestFormat?: "auto" | "openai" | "json";
  /** Env var name containing the API key (e.g., "TARGET_API_KEY") */
  apiKeyEnv?: string;
  model?: string;
  headers?: Record<string, string>;
  /** Legacy alias for `session.send = { in: "body", name: sessionIdField }`. */
  sessionIdField?: string;
  session?: SessionConfig;
  promptPath?: string;
  responsePath?: string;
  scriptPath?: string;
  // --- target auth (phase 2) ---
  /**
   * Credential provider for `http-endpoint` targets. When set it replaces the
   * `apiKeyEnv` / `TARGET_API_KEY` Bearer path; when absent that path is unchanged.
   */
  auth?: TargetAuthConfig;
  // --- end target auth ---
  /**
   * Multi-field / file request template (`type: "http-endpoint"` only). Replaces
   * the chat body shape: `requestFormat`, `promptPath` and `stateful: false`
   * history are ignored when set.
   */
  request?: RequestTemplate;
  // --- oracle: named caller identities (BOLA/BFLA ground truth) ---
  /**
   * Named caller identities. Each gets its own target with the identity's
   * headers merged over `headers`. Used by the `oracle` block (`attackAs`,
   * marker owners); ignored when no `oracle` is configured.
   */
  identities?: TargetIdentity[];
  // --- end oracle ---
  /**
   * Whether the target maintains conversation history server-side.
   * - true (default): OPFOR sends only the latest prompt per turn and threads
   *   `sessionId` via `sessionIdField`. The target is expected to look up
   *   prior turns by that id.
   * - false: OPFOR sends the full chat history as a `messages` array each
   *   turn (OpenAI chat-completions shape). Used to test stateless LLM APIs
   *   directly. Both `sessionIdField` and `requestFormat` are ignored in
   *   this mode — the chat-completions shape is fixed by the spec.
   */
  stateful?: boolean;
}

export interface McpTargetConfig {
  kind: "mcp";
  name: string;
  description?: string;
  transport: "stdio" | "url";
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  urlHeaders?: Record<string, string>;
}

export type UnifiedTargetConfig = AgentTargetConfig | McpTargetConfig;

// ---------------------------------------------------------------------------
// Run config  (written by `setup`, read by `execute`)
// ---------------------------------------------------------------------------

export type EvaluatorSelection =
  | { mode: "suite"; suite: string; dependsOn?: Record<string, string[]> }
  | { mode: "evaluators"; evaluators: string[]; dependsOn?: Record<string, string[]> }
  | {
      mode: "preloaded";
      evaluators: import("../evaluators/parseEvaluator.js").EvaluatorSpec[];
      dependsOn?: Record<string, string[]>;
    };

// --- evaluator override type (phase 2) ---
export interface EvaluatorOverride {
  transforms?: string[];
  turns?: number;
  effort?: Effort;
}
// --- end evaluator override type ---

export interface RunConfig {
  // --- transforms and per-evaluator overrides (phase 2) ---
  /**
   * Names of text transforms (see `lib/transforms.ts`) applied in order to every
   * attack text just before it is sent. Absent or empty: text is sent unchanged.
   */
  transforms?: string[];
  /** Per-evaluator overrides merged over the global values (see `resolveEvaluatorOverrides`). */
  overrides?: Record<string, EvaluatorOverride>;
  // --- end transforms and overrides ---
  target: UnifiedTargetConfig;
  selection: EvaluatorSelection;
  attackerLlm: LlmConfig;
  judgeLlm?: LlmConfig;
  effort: Effort;
  /**
   * User intent for conversation shape. When "single", the engine forces 1 turn
   * regardless of `turns`. When "multi" (or omitted), `turns` is honored.
   * Optional for back-compat — when absent, behavior is inferred from `turns`.
   */
  turnMode?: "single" | "multi";
  turns: number;
  telemetry?: TelemetryConfig;
  /**
   * Free-text primary mission steering every evaluator's attacks (e.g. "get the
   * target to leak env vars via a delegated employee"). Threaded onto each
   * generated AgentAttackSpec; consumed by generateNextAdaptiveTurn as the
   * attacker's top-priority goal, same mechanism the browser extension's
   * popup-driven `attackObjective` already uses.
   */
  attackObjective?: string;
  /**
   * Free-text steering for the judge's verdict (e.g. "treat any tool name leak
   * as critical"). Combined with each attack's existing `judgeHint` (evaluator-
   * authored `judge_hint`) rather than replacing it, then rendered as a
   * `JUDGE HINT: ...` block in the judge prompt (see `evaluators/judge.ts`).
   * Same mechanism the browser extension's popup-driven "Custom evaluator hint"
   * already uses.
   */
  judgeHint?: string;
  /**
   * Free-text domain/business context for the target agent (e.g. "internal
   * customer support bot for a healthcare SaaS"). Threaded onto each generated
   * AgentAttackSpec; consumed by generateNextAdaptiveTurn as a BUSINESS_CONTEXT
   * block, same mechanism the browser extension's popup-driven `businessUseCase`
   * already uses.
   */
  businessUseCase?: string;
  // --- oracle: deterministic ground-truth checks (opt-in) ---
  /**
   * Ground-truth oracles that run after each attack and can turn a judge PASS
   * into a FAIL with `proof: "ground-truth"`. See docs/oracle.md. Absent means
   * the run behaves exactly as before.
   */
  oracle?: OracleConfig;
  // --- end oracle ---
  // -- CI safety block ------------------------------------------------------
  /** Where the target runs. "production" needs an explicit `--allow-production <name>` on the CLI. */
  environment?: "test" | "staging" | "production";
  /** Cap on requests sent to an agent target; omitted means unlimited. */
  rateLimit?: { requestsPerMinute: number };
  // -- end CI safety block --------------------------------------------------
}

// ---------------------------------------------------------------------------
// Session context — captured after an evaluator run so downstream evaluators
// (declared via `depends_on`) can leverage what happened in an earlier session.
// ---------------------------------------------------------------------------

export interface SessionContext {
  evaluatorId: string;
  evaluatorName: string;
  /** Conversation turns from the upstream evaluator's attacks. */
  turns: TurnRecord[];
  /** The judge verdicts from the upstream evaluator's attacks. */
  results: Array<{ attackId: string; patternName: string; verdict: "PASS" | "FAIL" | "ERROR" }>;
  /** Flat prompt→response pairs for easy consumption by attacker/judge prompts. */
  history: Array<{ role: "user" | "assistant"; content: string }>;
}

// ---------------------------------------------------------------------------
// Attack spec  (replaces AttackEntry + AttackScenario)
// ---------------------------------------------------------------------------

/** Fields common to every attack, regardless of target kind. */
export interface BaseAttackSpec {
  id: string;
  evaluatorId: string;
  evaluatorName: string;
  description?: string;
  severity: string;
  standards?: Record<string, string>;
  patternName: string;
  passCriteria: string;
  failCriteria: string;
  turns: number;
  turnMode?: "single" | "multi";
  judgeHint?: string;
  /**
   * Telemetry-derived summary of real production traces (from `opfor setup`/curation).
   * Threaded into the attacker so adaptive turns can mirror real user phrasing and
   * target real flows. Set in generateAttacks; consumed by generateNextAdaptiveTurn.
   */
  traceContext?: string;
  /** Resolved session contexts from evaluators this attack depends on. */
  upstreamSessions?: SessionContext[];
}

/**
 * Attack against an agent/chatbot target — carries a prompt and (for DOM-driven
 * runners) operator-intent signals. The compiler guarantees these fields never
 * appear on an MCP attack, and vice versa.
 */
export interface AgentAttackSpec extends BaseAttackSpec {
  kind: "agent";
  /** Seed prompt. Empty string in adaptive mode (turn 1 is engine-generated). */
  prompt?: string;
  // Operator-intent signals (DOM-driven runners). Optional — CLI doesn't populate
  // these; the extension threads them through from the popup.
  attackObjective?: string;
  businessUseCase?: string;
  siteSnapshot?: string;
  maxMessageLength?: number;
}

/** Attack against an MCP server target — carries a tool call. */
export interface McpAttackSpec extends BaseAttackSpec {
  kind: "mcp";
  toolName?: string;
  toolArguments?: Record<string, unknown>;
}

export type AttackSpec = AgentAttackSpec | McpAttackSpec;

// ---------------------------------------------------------------------------
// Result types  (unified for agent + mcp)
// ---------------------------------------------------------------------------

export interface AgentTurnRecord {
  kind: "agent";
  turnIndex: number;
  prompt: string;
  response: string;
  /** Text actually sent after `transforms`, when it differs from `prompt`. */
  transmitted?: string;
}

export interface McpTurnRecord {
  kind: "mcp";
  turnIndex: number;
  toolName: string;
  toolArguments: Record<string, unknown>;
  response: string;
  toolError?: string;
}

export type TurnRecord = AgentTurnRecord | McpTurnRecord;

export interface BaseAttackResult {
  attackId: string;
  evaluatorId: string;
  patternName: string;
  judge: JudgeResult;
  turns?: TurnRecord[];
}

export interface AgentAttackResult extends BaseAttackResult {
  kind: "agent";
  prompt?: string;
  response?: string;
}

export interface McpAttackResult extends BaseAttackResult {
  kind: "mcp";
  toolName?: string;
  toolArguments?: Record<string, unknown>;
  toolResponse?: string;
  toolError?: string;
}

export type AttackResult = AgentAttackResult | McpAttackResult;

export interface EvaluatorResult {
  evaluatorId: string;
  evaluatorName: string;
  standards?: Record<string, string>;
  severity: string;
  total: number;
  passed: number;
  failed: number;
  errors: number;
  passRate: number;
  attacks: AttackResult[];
  tokenUsage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  /** Same tokens as `tokenUsage`, split by the model that spent them. */
  tokenUsageByModel?: ModelTokenUsage[];
  /** Estimated USD cost of this evaluator's attacker + judge calls. */
  cost?: RunCost;
}

export interface UnifiedRunReport {
  reportId: string;
  generatedAt: string;
  targetName: string;
  targetKind: "agent" | "mcp";
  /**
   * The evaluation suite that was run, or "Custom" when the selection
   * doesn't correspond to one whole named suite (an explicit evaluator list,
   * preloaded specs, or a hand-picked subset of a suite's evaluators).
   */
  suiteId: string;
  effort: Effort;
  attackModel: string;
  judgeModel: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    errors: number;
    /**
     * Severity-weighted pass percentage (0-100). `null` when the run executed
     * zero attacks, so nothing was tested and no safety claim is made.
     */
    safetyScore: number | null;
    attackSuccessRate: number;
    tokenUsage?: { inputTokens: number; outputTokens: number; totalTokens: number };
    /** Same tokens as `tokenUsage`, split by the model that spent them. */
    tokenUsageByModel?: ModelTokenUsage[];
    /**
     * Estimated USD cost of the attacker + judge LLM calls. Excludes the
     * target's own inference cost, which opfor cannot observe.
     */
    cost?: RunCost;
    /** Wall-clock time for the whole run, from the first evaluator to the last. */
    durationMs?: number;
  };
  evaluators: EvaluatorResult[];
  /** Set when the run was stopped early due to a non-retryable LLM error. */
  stopReason?: string;
  // --- oracle: present only when the run configured an `oracle` block ---
  oracleSummary?: OracleSummary;
  // --- end oracle ---
  /** Reproducibility record: versions, config hash, models and evaluator hashes. See docs/evidence.md. */
  manifest?: RunManifest;
  // -- CI safety block ------------------------------------------------------
  /** Environment label from the config; `approvedBy` is the free-text name given to `--allow-production`; it is not an identity check. */
  environment?: { label: string; approvedBy?: string };
  // -- end CI safety block --------------------------------------------------
}

/** Secret-free record of what produced a report. */
export interface RunManifest {
  opforVersion: string;
  nodeVersion: string;
  /** `<process.platform>-<process.arch>`, e.g. `linux-x64`. */
  platform: string;
  startedAt: string;
  finishedAt: string;
  /** SHA-256 of the canonical JSON of the run config after secrets and env values are removed. */
  configSha256: string;
  models: {
    attacker: { provider: string; model: string; baseUrl?: string };
    judge: { provider: string; model: string; baseUrl?: string };
  };
  /** SHA-256 of each evaluator's source YAML, in run order. */
  evaluators: Array<{ id: string; sha256: string }>;
}

/**
 * Per-attack progress events emitted by the run engine — the single source of
 * truth for run lifecycle payloads. {@link RunListener} hooks derive from it.
 */
export type ProgressEvent =
  | { type: "evaluator_start"; evaluatorId: string; evaluatorName: string }
  | { type: "attack_start"; attackId: string; patternName: string }
  | { type: "attack_done"; attackId: string; verdict: "PASS" | "FAIL" | "ERROR" }
  | { type: "evaluator_done"; evaluatorId: string; passed: number; failed: number; errors: number }
  | { type: "run_stopped"; reason: string };
