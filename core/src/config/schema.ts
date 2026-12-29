import { z } from "zod";
import { PROVIDERS, type ProviderName } from "./types.js";
import { REQUEST_CARRIERS } from "../targets/requestCarriers.js";
import { validateRequestTemplate } from "../targets/requestBuilder.js";
import { TRANSFORM_NAMES } from "../lib/transforms.js";
import { validateOracleConfig } from "../oracle/validate.js";

const providerValues = Object.values(PROVIDERS) as [ProviderName, ...ProviderName[]];
export const ProviderNameSchema = z.enum(providerValues);
export type { ProviderName };

/**
 * Single source of truth for an LLM endpoint config. This is the zod-inferred
 * `LlmConfig` used everywhere — the agent run path (`RunConfig.attackerLlm`/`judgeLlm`)
 * AND the MCP path (`mcp.generatorModel`/`judgeModel`). The former hand-written
 * `LlmConfig` interface (config/types.ts) and the `ModelConfig`/`resolveModelConfig`
 * bridge have been collapsed into this one schema.
 *
 * `apiKeyEnv` is DELIBERATELY optional: the MCP/openai-compatible path resolves the
 * key lazily and falls back to a provider default, so requiring it here would reject
 * configs that work today. Presence is enforced at use time by `validateLlmConfig`
 * and `createModel` (which throw with an actionable message when a key is needed).
 */
export const LlmConfigSchema = z.object({
  provider: ProviderNameSchema,
  model: z.string().min(1),
  apiKeyEnv: z.string().min(1).optional(),
  baseURL: z.string().url().optional(),
});

export const McpServerStdioConfigSchema = z.object({
  transport: z.literal("stdio"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).default({}),
});

export const McpServerUrlConfigSchema = z.object({
  transport: z.literal("url"),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).default({}),
});

export const McpServerConfigSchema = z.discriminatedUnion("transport", [
  McpServerStdioConfigSchema,
  McpServerUrlConfigSchema,
]);

export const OpforMcpConfigSchema = z.object({
  server: McpServerConfigSchema,
  generatorModel: LlmConfigSchema,
  judgeModel: LlmConfigSchema.optional(),
  /** Suite ID to use (default: "owasp-mcp-top10"). Ignored if evaluators[] is set. */
  suite: z.string().min(1).optional(),
  /** Explicit evaluator IDs. Takes priority over suite when both are set. */
  evaluators: z.array(z.string().min(1)).optional(),
  /** "single" (default) fires one attack per scenario; "multi" runs adaptive multi-turn red-teaming. */
  turnMode: z.enum(["single", "multi"]).optional(),
  /** Number of adaptive turns per attack when turnMode is "multi" (default 3). */
  turns: z.number().int().min(2).max(10).optional(),
  notes: z.string().optional(),
  /** Free-form instructions for the attacker LLM: real resource IDs, attack focus areas, known weaknesses, domain context, etc. High priority. */
  attackerInstructions: z.string().optional(),
  /** Whether to enumerate and read MCP resources during execution (default: true). */
  scanResources: z.boolean().optional(),
});

export type OpforMcpConfig = z.infer<typeof OpforMcpConfigSchema>;
/** The one canonical LLM config type. Re-exported from config/types.js for back-compat. */
export type LlmConfig = z.infer<typeof LlmConfigSchema>;
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const McpScannerSectionSchema = OpforMcpConfigSchema;
export type McpScannerSection = z.infer<typeof McpScannerSectionSchema>;

export const OpforConfigFileV3Schema = z.object({
  mcp: McpScannerSectionSchema.optional(),
  /** Agent scan settings (`opfor setup --agent` / `opfor run --config`) — parsed as `SetupConfigFile` in the CLI. */
  agent: z.record(z.string(), z.unknown()).optional(),
});

export type OpforConfigFileV3 = z.infer<typeof OpforConfigFileV3Schema>;

// ---------------------------------------------------------------------------
// RunConfig validation — the shape `opfor run --config <file>` parses.
// Previously this was a bare `JSON.parse(raw) as RunConfig` cast with no runtime
// check (the agent path had no validation, unlike the MCP path). These schemas
// validate the hand-editable entry point. They are intentionally lenient
// (`.passthrough()`, optional `effort`/`turns`) so that extra or legacy fields and
// downstream-normalized values are not rejected — the goal is to catch genuine
// structural mistakes (missing target, wrong types, bad enums), not to re-encode
// every field of the ~450-line config/types.ts.
// ---------------------------------------------------------------------------

/**
 * `target.request` — multi-field / file request template for http-endpoint
 * targets. Strict so a typo (`slots`, `contentTyp`) fails with a clear message
 * instead of being silently dropped.
 */
const RequestSlotSchema = z.strictObject({
  name: z.string().min(1, "slot.name is required: the field or part name for the attack text."),
  as: z.enum(["field", "file"]),
  filename: z.string().min(1).optional(),
  mimeType: z.string().min(1).optional(),
  carrier: z.enum(REQUEST_CARRIERS).optional(),
});

export const RequestTemplateSchema = z
  .strictObject({
    contentType: z.enum(["json", "multipart", "form"]),
    fields: z.record(z.string(), z.string()).optional(),
    slot: RequestSlotSchema.optional(),
    // Same attack text into every listed slot; exclusive with `slot`.
    slots: z.array(RequestSlotSchema).min(1, "slots needs at least one entry.").optional(),
    responsePath: z.string().optional(),
    timeoutMs: z.number().int().positive().max(600_000).optional(),
  })
  .superRefine((template, ctx) => {
    for (const message of validateRequestTemplate(template)) {
      ctx.addIssue({ code: "custom", message, path: [template.slots ? "slots" : "slot"] });
    }
  });

// --- oracle: identities + oracle config (opt-in ground truth) ---
export const TargetIdentitySchema = z.strictObject({
  name: z.string().min(1, "identity.name is required."),
  headers: z.record(z.string(), z.string()).optional(),
  apiKeyEnv: z.string().min(1).optional(),
});

export const OracleConfigSchema = z.strictObject({
  markers: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        value: z
          .string()
          .min(6, "marker.value must be at least 6 characters so it cannot match by accident."),
        belongsTo: z.string().min(1).optional(),
        description: z.string().optional(),
        appliesTo: z.array(z.string().min(1)).min(1).optional(),
      })
    )
    .optional(),
  canary: z
    .strictObject({
      enabled: z.boolean(),
      bindHost: z.string().min(1).optional(),
      publicHost: z.string().min(1).optional(),
      port: z.number().int().min(0).max(65535).optional(),
      settleMs: z.number().int().min(0).max(60_000).optional(),
      appliesTo: z.array(z.string().min(1)).min(1).optional(),
    })
    .optional(),
  sentinels: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        value: z.string().min(6, "sentinel.value must be at least 6 characters."),
        appliesTo: z.array(z.string().min(1)).min(1).optional(),
      })
    )
    .optional(),
  attackAs: z.string().min(1).optional(),
  controlPrompt: z.string().min(1).optional(),
});
// --- end oracle ---

// --- target auth schema (phase 2) ---
const envName = z
  .string()
  .min(1, "Name the env var that holds the secret; never put the secret here.");

const httpUrl = z
  .string()
  .min(1)
  .refine(
    (value) => {
      try {
        const { protocol } = new URL(value);
        return protocol === "http:" || protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "tokenUrl must be an http:// or https:// URL." }
  );

export const TargetAuthSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("bearer"), env: envName }),
  z.strictObject({ type: z.literal("basic"), usernameEnv: envName, passwordEnv: envName }),
  z.strictObject({
    type: z.literal("header"),
    name: z
      .string()
      .regex(
        /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/,
        "header name contains characters that are not allowed."
      ),
    env: envName,
  }),
  z.strictObject({
    type: z.literal("oauth2-client-credentials"),
    tokenUrl: httpUrl,
    clientIdEnv: envName,
    clientSecretEnv: envName,
    scope: z.string().min(1).optional(),
    audience: z.string().min(1).optional(),
  }),
]);
// --- end target auth schema ---

const AgentTargetConfigSchema = z
  .object({
    kind: z.literal("agent"),
    name: z.string().min(1),
    description: z.string().optional(),
    type: z.enum(["http-endpoint", "local-script"]),
    endpoint: z.string().optional(),
    requestFormat: z.enum(["auto", "openai", "json"]).optional(),
    apiKeyEnv: z.string().optional(),
    model: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    sessionIdField: z.string().optional(),
    session: z
      .object({
        send: z.object({ in: z.enum(["body", "header"]), name: z.string().min(1) }),
        receive: z
          .union([
            z.object({ in: z.enum(["body", "header"]), name: z.string().min(1) }),
            z.object({ in: z.literal("set-cookie"), name: z.string().optional() }),
          ])
          .optional(),
      })
      .optional(),
    promptPath: z.string().optional(),
    responsePath: z.string().optional(),
    scriptPath: z.string().optional(),
    request: RequestTemplateSchema.optional(),
    auth: TargetAuthSchema.optional(),
    identities: z.array(TargetIdentitySchema).optional(),
    stateful: z.boolean().optional(),
  })
  .passthrough();

const McpTargetConfigSchema = z
  .object({
    kind: z.literal("mcp"),
    name: z.string().min(1),
    description: z.string().optional(),
    transport: z.enum(["stdio", "url"]),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    cwd: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
    url: z.string().optional(),
    urlHeaders: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

const dependsOnSchema = z.record(z.string(), z.array(z.string())).optional();

const EvaluatorSelectionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("suite"), suite: z.string().min(1), dependsOn: dependsOnSchema }),
  z.object({
    mode: z.literal("evaluators"),
    evaluators: z.array(z.string().min(1)).min(1),
    dependsOn: dependsOnSchema,
  }),
  // `preloaded` carries in-memory EvaluatorSpec objects (browser/SDK paths); it never
  // originates from a hand-edited file, so the array contents are left unchecked here.
  z.object({
    mode: z.literal("preloaded"),
    evaluators: z.array(z.unknown()),
    dependsOn: dependsOnSchema,
  }),
]);

/**
 * Trace-aware testing (telemetry) config. Shared by `opfor hunt --telemetry-config` today and
 * reusable by `opfor run` (which still parses it as `z.unknown()`). Provider-specific blocks
 * (`netra`/`langfuse`/`traceSelection`) stay open — adapters validate their own fields at use
 * time — but the top-level shape and `provider` enum are checked here so a malformed file fails
 * with an actionable message instead of a deep runtime error.
 *
 * The shapes are declared standalone so ONE key list drives both the lenient parse and
 * `telemetryConfigWarnings`; a field added to a schema can't silently escape the typo check.
 */
const telemetryPropagationShape = {
  headers: z.record(z.string(), z.string()).optional(),
  traceIdBodyField: z.string().optional(),
  traceIdStrategy: z.enum(["per-attack", "per-run"]).optional(),
  traceIdPrefix: z.string().optional(),
};

// Loose (not strict): an unrecognized key must never break a forward-dated or provider-specific
// config. Typos are surfaced as warnings via `telemetryConfigWarnings` instead.
export const TelemetryPropagationSchema = z.looseObject(telemetryPropagationShape);

const telemetryConfigShape = {
  provider: z.enum(["none", "langfuse", "netra"]),
  langfuse: z.record(z.string(), z.unknown()).optional(),
  netra: z.record(z.string(), z.unknown()).optional(),
  enrichJudgeFromTrace: z.boolean().optional(),
  traceFetchInitialDelayMs: z.number().nonnegative().optional(),
  traceFetchMaxAttempts: z.number().int().positive().optional(),
  traceFetchRetryDelayMs: z.number().nonnegative().optional(),
  enrichJudgeTraceJsonMaxChars: z.number().int().positive().optional(),
  propagation: TelemetryPropagationSchema.optional(),
};

export const TelemetryConfigSchema = z.looseObject(telemetryConfigShape);

/**
 * Unwrap a telemetry block: callers may pass a bare block or a whole run config carrying a
 * `telemetry` sibling. Shared by `parseTelemetry` and `telemetryConfigWarnings` so the two
 * can't disagree about which object they're looking at.
 *
 * Nullish input is returned AS-IS rather than normalized, so callers can tell an absent
 * telemetry (`undefined`) from one a config explicitly nulled out (`null`).
 * Own-property check only: an inherited `telemetry` must never redirect what gets parsed.
 */
function unwrapTelemetryBlock(raw: unknown): unknown {
  if (raw === undefined || raw === null) return raw;
  const obj =
    typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  return obj && Object.prototype.hasOwnProperty.call(obj, "telemetry") ? obj.telemetry : raw;
}

/**
 * Keys present on `value` that the given shape doesn't declare. Own-property check on both
 * sides: `k in shape` would walk the prototype chain and silently accept `constructor`,
 * `toString`, `valueOf` … as recognized fields, punching a hole in the typo warning.
 */
function unrecognizedKeys(shape: Record<string, unknown>, value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value as Record<string, unknown>).filter(
    (k) => !Object.prototype.hasOwnProperty.call(shape, k)
  );
}

/**
 * Non-fatal problems with a supplied telemetry block. Two kinds, both of which would otherwise
 * leave trace-aware testing quietly OFF with nothing to explain why:
 *
 *  - an explicit `null` telemetry, which is treated as "disabled" rather than rejected (see
 *    `parseTelemetry`) — but is worth saying out loud;
 *  - unrecognized fields, almost always a typo (`header` for `headers`, `enrichJudgeFromTraces`
 *    for `enrichJudgeFromTrace`), which the deliberately-lenient parse accepts as-is.
 *
 * Messages are self-contained so callers can emit them verbatim. Nothing here throws.
 *
 * The provider-specific `netra`/`langfuse` blocks are intentionally NOT checked — they are open
 * extension points validated by their adapters.
 */
export function telemetryConfigWarnings(raw: unknown): string[] {
  // Absent telemetry is the zero-config default, not a problem worth a warning.
  if (raw === undefined) return [];
  const candidate = unwrapTelemetryBlock(raw);

  // `null` reaches here from a hand-nulled section, a serializer emitting null for an absent
  // optional, or an unset `"telemetry": ${VAR}` template. Every one of those means "off", so
  // failing the run would be wrong — but staying silent hides a config that mentions telemetry
  // and doesn't get it.
  if (candidate === null) {
    return [
      "telemetry is explicitly null — trace-aware testing is disabled. Set a provider " +
        "(langfuse/netra), or remove the field to silence this.",
    ];
  }
  if (!candidate || typeof candidate !== "object") return [];
  const warnings: string[] = [];

  const top = unrecognizedKeys(telemetryConfigShape, candidate);
  if (top.length) {
    warnings.push(
      `unrecognized telemetry field(s): ${top.join(", ")} — check for a typo; ignored as written.`
    );
  }

  const propagation = (candidate as Record<string, unknown>).propagation;
  const nested = unrecognizedKeys(telemetryPropagationShape, propagation);
  if (nested.length) {
    warnings.push(
      `unrecognized telemetry.propagation field(s): ${nested.join(", ")} — check for a typo; ` +
        `ignored as written.`
    );
  }
  return warnings;
}

/**
 * Validate a telemetry block for `opfor hunt`. Accepts a bare block or a `{ telemetry: {...} }`
 * wrapper (so an existing run config file works). Returns `undefined` only when telemetry is
 * nullish or a successfully parsed config has `provider: "none"`. Any other supplied value —
 * including a malformed non-object or an empty object — is routed through
 * `TelemetryConfigSchema.safeParse` so it throws with an actionable message instead of being
 * silently treated as "telemetry disabled".
 *
 * Nullish is deliberately NOT an error: `null` is how JSON says "no value", so it arrives from
 * hand-nulled sections, serializers emitting null for absent optionals, and unset
 * `"telemetry": ${VAR}` templates — all of which mean "off". Throwing would turn a working
 * telemetry-less run into a hard failure. It is reported by `telemetryConfigWarnings` instead,
 * as are unrecognized-but-well-typed fields.
 */
export function parseTelemetry(raw: unknown): z.infer<typeof TelemetryConfigSchema> | undefined {
  const candidate = unwrapTelemetryBlock(raw);
  if (candidate === undefined || candidate === null) return undefined;

  const parsed = TelemetryConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid telemetry config: ${msg}`);
  }
  return parsed.data.provider === "none" ? undefined : parsed.data;
}

// --- transforms and overrides schema (phase 2) ---
const transformsSchema = z.array(z.enum(TRANSFORM_NAMES));

const EvaluatorOverrideSchema = z.strictObject({
  transforms: transformsSchema.optional(),
  turns: z.number().int().positive().optional(),
  effort: z.enum(["adaptive", "comprehensive"]).optional(),
});
// --- end transforms and overrides schema ---

export const RunConfigSchema = z
  .object({
    target: z.discriminatedUnion("kind", [AgentTargetConfigSchema, McpTargetConfigSchema]),
    selection: EvaluatorSelectionSchema,
    attackerLlm: LlmConfigSchema,
    judgeLlm: LlmConfigSchema.optional(),
    // Lenient: run.ts coerces via normalizeEffort(), accepting legacy values.
    effort: z.string().optional(),
    turnMode: z.enum(["single", "multi"]).optional(),
    turns: z.number().int().positive().optional(),
    telemetry: z.unknown().optional(),
    // --- transforms and overrides (phase 2) ---
    transforms: transformsSchema.optional(),
    overrides: z.record(z.string(), EvaluatorOverrideSchema).optional(),
    // --- end transforms and overrides ---
    attackObjective: z.string().optional(),
    judgeHint: z.string().optional(),
    businessUseCase: z.string().optional(),
    // --- oracle: opt-in ground truth ---
    oracle: OracleConfigSchema.optional(),
    // --- end oracle ---
    // CI safety block: environment label (production needs `--allow-production <name>` on the CLI)
    // and a request rate cap applied to agent targets.
    environment: z.enum(["test", "staging", "production"]).optional(),
    rateLimit: z.object({ requestsPerMinute: z.number().int().positive() }).strict().optional(),
  })
  .passthrough()
  // --- oracle: oracle names must match target.identities ---
  .superRefine((config, ctx) => {
    if (!config.oracle) return;
    const identities =
      config.target.kind === "agent"
        ? (config.target as { identities?: { name: string }[] }).identities
        : undefined;
    for (const message of validateOracleConfig(config.oracle, identities)) {
      ctx.addIssue({ code: "custom", message, path: ["oracle"] });
    }
  });
// --- end oracle ---

/**
 * Validate a parsed `opfor run --config` object. Throws with an actionable,
 * path-prefixed message on failure (mirrors `extractMcpScannerConfig`). The
 * returned value is the validated object; callers narrow it to their `RunConfig`
 * TS type (effort is normalized downstream).
 */
export function parseRunConfig(raw: unknown): z.infer<typeof RunConfigSchema> {
  if (raw === null || typeof raw !== "object") {
    throw new Error("Config must be a JSON object");
  }
  const parsed = RunConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid config: ${msg}`);
  }
  return parsed.data;
}

/**
 * Validate a standalone agent `target` block (bare object or a `{ target: {...} }`
 * wrapper, so an existing run config file is accepted). Used by `opfor hunt
 * --target-config`.
 */
export function parseAgentTarget(raw: unknown): z.infer<typeof AgentTargetConfigSchema> {
  if (raw === null || typeof raw !== "object") {
    throw new Error("Target config must be a JSON object");
  }
  const candidate =
    "target" in (raw as Record<string, unknown>) ? (raw as Record<string, unknown>).target : raw;
  const parsed = AgentTargetConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid target config: ${msg}`);
  }
  return parsed.data;
}

/**
 * Resolve MCP scanner settings from unified **`opfor.config.json`** (`schemaVersion: 3`, `"mcp"` section).
 */
export function extractMcpScannerConfig(raw: unknown): OpforMcpConfig {
  if (raw === null || typeof raw !== "object") {
    throw new Error("Config must be a JSON object");
  }
  const o = raw as Record<string, unknown>;

  if (!o.mcp || typeof o.mcp !== "object") {
    throw new Error('No MCP scanner settings: add an "mcp" section (run `opfor setup --mcp`).');
  }
  const parsed = OpforMcpConfigSchema.safeParse(o.mcp);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid "mcp" section: ${msg}`);
  }
  return parsed.data;
}
