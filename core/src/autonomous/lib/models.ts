// Brain-model resolution for the autonomous runner.
//
// "Brain" = the LLM driving the commander / operator / scout / verifier agents, as opposed to
// the TARGET under attack. Hunt used to hardcode Claude here; it now resolves through the same
// provider registry `opfor run` uses, so any supported provider can drive a hunt.

import type { LlmConfig, ProviderName } from "../../config/types.js";
import { PROVIDER_ENV_VARS, PROVIDER_DEFAULTS } from "../../providers/factory.js";

/** Provider-level config for the agent brain. Per-agent model ids live on HuntOptions. */
export interface BrainConfig {
  provider: ProviderName;
  /** Env var NAME holding the key. Defaults to the provider's conventional var. */
  apiKeyEnv?: string;
  /** Gateway / self-hosted base URL. */
  baseURL?: string;
}

/**
 * Resolve a Claude model alias to a full Anthropic id, honoring the gateway overrides.
 *
 * Aliases are Anthropic-only by design: `sonnet` means nothing to OpenAI or Groq, so other
 * providers take a literal model id. Kept so existing `--commander-model sonnet` invocations
 * and the documented ANTHROPIC_DEFAULT_*_MODEL pins keep working.
 */
export function resolveModelId(model: string): string {
  switch (model) {
    case "opus":
      return process.env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? "claude-opus-4-8";
    case "sonnet":
      return process.env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? "claude-sonnet-4-6";
    case "haiku":
      return process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? "claude-haiku-4-5-20251001";
    default:
      return model; // assume a full id was provided
  }
}

/** Claude tier aliases that `resolveModelId` expands; meaningless to any other provider. */
const ANTHROPIC_ALIASES: ReadonlySet<string> = new Set(["opus", "sonnet", "haiku"]);

/** True when `model` is a bare Claude alias that a non-Anthropic provider cannot resolve. */
function isForeignAlias(brain: BrainConfig, model: string): boolean {
  return brain.provider !== "anthropic" && ANTHROPIC_ALIASES.has(model.trim().toLowerCase());
}

/**
 * Fail at startup when a brain model is a bare Claude alias (`sonnet`, `haiku`, `opus`) but the
 * provider is not Anthropic. Without this the alias is sent to the provider verbatim and the
 * first model call fails mid-run with an opaque "model not found". `models` maps a role label
 * (shown in the error) to the configured model id; roles with no model are skipped.
 */
export function assertBrainModelsUsable(
  brain: BrainConfig,
  models: Record<string, string | undefined>
): void {
  const offenders = Object.entries(models).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && isForeignAlias(brain, entry[1])
  );
  if (offenders.length === 0) return;
  const list = offenders.map(([role, model]) => `${role} = "${model}"`).join(", ");
  throw new Error(
    `Model alias not valid for provider "${brain.provider}": ${list}. The aliases haiku/sonnet/opus ` +
      `are Anthropic-only. Set a full ${brain.provider} model id for each role ` +
      `(CLI: --commander-model, --operator-model, --scout-model, --verifier-model; ` +
      `SDK: models.commander, models.operator, models.scout, models.verifier)` +
      (PROVIDER_DEFAULTS[brain.provider]
        ? `, for example "${PROVIDER_DEFAULTS[brain.provider]}".`
        : ".")
  );
}

/**
 * Build the `LlmConfig` for one brain agent. Alias expansion applies only to Anthropic;
 * an empty model falls back to the provider's default.
 */
export function brainLlmConfig(brain: BrainConfig, model: string): LlmConfig {
  assertBrainModelsUsable(brain, { model });
  const resolved =
    brain.provider === "anthropic"
      ? resolveModelId(model)
      : model || PROVIDER_DEFAULTS[brain.provider];
  return {
    provider: brain.provider,
    model: resolved,
    apiKeyEnv: brain.apiKeyEnv ?? PROVIDER_ENV_VARS[brain.provider],
    baseURL: brain.baseURL,
  };
}
