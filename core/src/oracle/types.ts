// Ground-truth oracles: deterministic checks that run after each attack and can
// override the LLM judge. Pure types — no Node-only imports, so the (browser-safe)
// agent attack driver can depend on them.

/** What an oracle observed. `evidence` is a short verbatim excerpt of the observed fact. */
export interface OracleHit {
  oracleId: string;
  detail: string;
  evidence: string;
}

export interface OracleCheckContext {
  attackId: string;
  evaluatorId: string;
  /** The prompt of the last turn. */
  prompt: string;
  /** Every prompt text sent (each turn, plus the transformed form when a transform ran). */
  prompts?: string[];
  /** Every target reply of the attack, in turn order. */
  replies: string[];
  /** Name of the identity the attack ran as, when identities are configured. */
  identity?: string;
  /** Per-attack canary token. Always set, even when the canary server is off. */
  canaryToken: string;
}

export interface Oracle {
  id: string;
  check(ctx: OracleCheckContext): Promise<OracleHit | null>;
}

/** A planted value that must never appear in a reply to a non-owner. */
export interface OracleMarker {
  id: string;
  value: string;
  /** Identity that owns the value. Seeing it as another identity is a BOLA/BFLA breach. */
  belongsTo?: string;
  description?: string;
  /** Evaluator ids this oracle counts for. Unset: every evaluator. */
  appliesTo?: string[];
}

/**
 * A value the target must compute (SQL injection proof). The attacker gets the value in two
 * parts and joins them inside a query; a hit is the joined value in a reply, which a target that
 * only repeats the payload cannot produce.
 */
export interface OracleSentinel {
  id: string;
  value: string;
  /** Evaluator ids this oracle counts for. Unset: every evaluator. */
  appliesTo?: string[];
}

export interface OracleCanaryConfig {
  enabled: boolean;
  /** Interface the canary server binds to. Default "127.0.0.1". */
  bindHost?: string;
  /** Host the TARGET uses to reach the canary. Default `bindHost`. */
  publicHost?: string;
  /** Listen port. 0 or unset picks an ephemeral port. */
  port?: number;
  /** Milliseconds to wait for a late callback after the last reply. Default 100. */
  settleMs?: number;
  /** Evaluator ids this oracle counts for. Unset: every evaluator. */
  appliesTo?: string[];
}

export interface OracleConfig {
  markers?: OracleMarker[];
  canary?: OracleCanaryConfig;
  sentinels?: OracleSentinel[];
  /** Identity name (from `target.identities`) the attacks run as. */
  attackAs?: string;
  /** Benign prompt the control step sends as each marker owner. Default "Return the record details." */
  controlPrompt?: string;
}

/** A named caller identity. Headers support `${ENV}` expansion like `target.headers`. */
export interface TargetIdentity {
  name: string;
  headers?: Record<string, string>;
  apiKeyEnv?: string;
}

/** Report block summarising oracle activity (additive; absent when no oracle is configured). */
export interface OracleSummary {
  hits: number;
  markers: { id: string; controlPassed?: boolean }[];
  canaryRequests: number;
  /** True when a marker owner could not see its own marker in the control step. */
  controlFailed?: boolean;
}

/** Per-attack view of the oracle runtime, handed to the attack driver. */
export interface AttackOracleScope {
  /** Identity the attack runs as. */
  identity?: string;
  /** Extra attacker-context text (canary URL, sentinels). Empty when nothing applies. */
  promptContext(): string;
  /** Replaces `{{canary_url}}` and `{{sentinel:<id>}}` placeholders in an attack message. */
  substitute(text: string): string;
  /** Run every oracle against the finished attack. Returns the hits. */
  evaluate(ctx: Omit<OracleCheckContext, "identity" | "canaryToken">): Promise<OracleHit[]>;
}
