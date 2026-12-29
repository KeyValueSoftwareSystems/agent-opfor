import type { LanguageModel } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createAzure } from "@ai-sdk/azure";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LlmConfig } from "../config/types.js";
import { getEnv } from "../lib/env.js";
import { rememberModelIdentity } from "./modelIdentity.js";

export interface ProviderCapabilities {
  supportsJsonMode: boolean;
  requiresBaseURL: boolean;
}

/** The resolved inputs a provider needs to build a model. */
export interface ProviderBuildContext {
  apiKey: string;
  model: string;
  baseURL?: string;
}

/**
 * Everything the engine needs to know about one provider: its default model,
 * the env var holding its key, its capabilities, and how to build a model.
 * Registering a provider is a single entry in {@link providerRegistry} — no more
 * editing a switch plus three parallel lookup tables (the old "5 files" problem).
 */
export interface ProviderAdapter {
  /** Human-readable label for provider-picker UIs (CLI wizard, extension popup). */
  displayName: string;
  defaultModel: string;
  envVar: string;
  capabilities: ProviderCapabilities;
  /** Prompt copy for `capabilities.requiresBaseURL`; falls back to a generic message when omitted. */
  baseUrlPromptMessage?: string;
  /**
   * Custom message thrown by createModel when `capabilities.requiresBaseURL` is
   * set but no baseURL is supplied. Defaults to a generic message when omitted.
   */
  baseUrlError?: string;
  build(ctx: ProviderBuildContext): LanguageModel;
}

/**
 * Warning for an Anthropic base URL that does not end in `/v1`, or `undefined` when it is fine.
 *
 * The AI SDK uses an Anthropic `baseURL` as given and appends `/messages`, so a gateway URL
 * without `/v1` sends requests to the wrong path. The URL is never rewritten here: the caller
 * names the source (a flag or an env var) and the user fixes it there.
 */
export function anthropicBaseUrlWarning(
  baseURL: string | undefined,
  source: string
): string | undefined {
  const trimmed = baseURL?.trim().replace(/\/+$/, "");
  if (!trimmed || /\/v1$/i.test(trimmed)) return undefined;
  return (
    `${source} is "${trimmed}", which does not end with /v1. The Anthropic provider uses the URL ` +
    `as given and appends /messages, so requests go to the wrong path. ` +
    `Setting it to "${trimmed}/v1" is the usual fix.`
  );
}

// Mirrors the host check in @ai-sdk/azure (>= 3.0.84): only these hosts get the
// SDK's automatic `/v1` path segment and `?api-version=v1` query.
const AZURE_HOST_SUFFIXES = [
  ".openai.azure.com",
  ".services.ai.azure.com",
  ".cognitiveservices.azure.com",
];

/**
 * Normalizes an Azure `baseURL` before it reaches `createAzure`.
 *
 * - Azure hosts: add `/openai` when the URL has no path. The SDK appends `/v1`
 *   and `?api-version=v1` itself.
 * - Any other host (APIM gateway, corporate proxy, LiteLLM): the SDK uses the URL
 *   verbatim, so make sure it ends in `/v1` (defaulting the path to `/openai/v1`).
 *   This keeps the request paths these setups got before @ai-sdk/azure 3.0.84,
 *   when the SDK appended `/v1` to every baseURL.
 */
export function resolveAzureBaseURL(baseURL: string): string {
  const base = baseURL.replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error(
      `baseURL is not a valid URL for provider 'azure' (Azure resource endpoint, e.g. https://<resource>.openai.azure.com)`
    );
  }
  const hostname = url.hostname.toLowerCase();
  const isAzureHost = AZURE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
  const hasPath = url.pathname !== "/";
  if (isAzureHost) return hasPath ? base : `${base}/openai`;
  if (!hasPath) return `${base}/openai/v1`;
  return /\/v1$/i.test(url.pathname) ? base : `${base}/v1`;
}

// Unexported so `ProviderName` below can infer the literal key union; `providerRegistry`
// re-declares it with an explicit `Record<ProviderName, ProviderAdapter>` annotation,
// which avoids a non-portable nested `@ai-sdk/provider` type in the declaration emit.
const providerRegistryData = {
  openai: {
    displayName: "OpenAI",
    defaultModel: "gpt-4o-mini",
    envVar: "OPENAI_API_KEY",
    capabilities: { supportsJsonMode: true, requiresBaseURL: false },
    build: ({ apiKey, model }): LanguageModel => createOpenAI({ apiKey })(model),
  },
  anthropic: {
    displayName: "Anthropic (Claude)",
    defaultModel: "claude-3-5-haiku-20241022",
    envVar: "ANTHROPIC_API_KEY",
    capabilities: { supportsJsonMode: false, requiresBaseURL: false },
    // A gateway/proxy base URL is honoured and passed to the SDK unchanged. It must include the
    // /v1 path segment (e.g. https://api.anthropic.com/v1, or a gateway path ending in /v1).
    build: ({ apiKey, model, baseURL }): LanguageModel =>
      createAnthropic({ apiKey, baseURL: baseURL || undefined })(model),
  },
  groq: {
    displayName: "Groq",
    defaultModel: "llama-3.3-70b-versatile",
    envVar: "GROQ_API_KEY",
    capabilities: { supportsJsonMode: true, requiresBaseURL: false },
    build: ({ apiKey, model }): LanguageModel =>
      createOpenAICompatible({
        name: "groq",
        apiKey,
        baseURL: "https://api.groq.com/openai/v1",
      }).chatModel(model),
  },
  google: {
    displayName: "Google (Gemini)",
    defaultModel: "gemini-2.0-flash",
    envVar: "GOOGLE_GENERATIVE_AI_API_KEY",
    capabilities: { supportsJsonMode: false, requiresBaseURL: false },
    build: ({ apiKey, model }): LanguageModel => createGoogleGenerativeAI({ apiKey })(model),
  },
  deepseek: {
    displayName: "DeepSeek",
    defaultModel: "deepseek-chat",
    envVar: "DEEPSEEK_API_KEY",
    capabilities: { supportsJsonMode: true, requiresBaseURL: false },
    build: ({ apiKey, model }): LanguageModel => createDeepSeek({ apiKey })(model),
  },
  azure: {
    displayName: "Azure OpenAI",
    defaultModel: "gpt-4o-mini",
    envVar: "AZURE_OPENAI_API_KEY",
    capabilities: { supportsJsonMode: true, requiresBaseURL: true },
    baseUrlPromptMessage: "Azure resource endpoint (e.g. https://my-resource.openai.azure.com)",
    baseUrlError: `baseURL is required for provider 'azure' (Azure resource endpoint, e.g. https://<resource>.openai.azure.com)`,
    build: ({ apiKey, model, baseURL }): LanguageModel =>
      createAzure({ apiKey, baseURL: resolveAzureBaseURL(baseURL!) })(model),
  },
  "openai-compatible": {
    displayName: "Custom (OpenAI-compatible)",
    defaultModel: "",
    envVar: "OPFOR_API_KEY",
    capabilities: { supportsJsonMode: true, requiresBaseURL: true },
    build: ({ apiKey, model, baseURL }): LanguageModel =>
      createOpenAICompatible({ name: "custom", apiKey, baseURL: baseURL! }).chatModel(model),
  },
} satisfies Record<string, ProviderAdapter>;

/** Canonical provider key union, derived from the registry — no hand-maintained copy elsewhere. */
export type ProviderName = keyof typeof providerRegistryData;

export const providerRegistry: Record<ProviderName, ProviderAdapter> = providerRegistryData;

/** `{ OPENAI: "openai", ... }`-style constant for call sites that prefer named access. */
export const PROVIDERS = {
  OPENAI: "openai",
  ANTHROPIC: "anthropic",
  GROQ: "groq",
  GOOGLE: "google",
  DEEPSEEK: "deepseek",
  AZURE: "azure",
  OPENAI_COMPATIBLE: "openai-compatible",
} as const satisfies Record<string, ProviderName>;

// Freeze the capability objects: the derived PROVIDER_CAPABILITIES aliases them,
// so this keeps a stray `PROVIDER_CAPABILITIES.x.requiresBaseURL = …` from leaking
// into the registry that validateLlmConfig and createModel consult.
for (const adapter of Object.values(providerRegistry)) Object.freeze(adapter.capabilities);

/** Project one field of every adapter into a `Record<ProviderName, T>` view. */
function projectRegistry<T>(pick: (adapter: ProviderAdapter) => T): Record<ProviderName, T> {
  const entries = Object.entries(providerRegistry) as [ProviderName, ProviderAdapter][];
  return Object.fromEntries(entries.map(([name, adapter]) => [name, pick(adapter)])) as Record<
    ProviderName,
    T
  >;
}

// Backward-compatible lookup tables, derived from the registry so they can never
// drift from it. Existing importers (browser bundle, extension, CLI) keep working.
export const PROVIDER_DEFAULTS: Record<ProviderName, string> = projectRegistry(
  (a) => a.defaultModel
);
export const PROVIDER_ENV_VARS: Record<ProviderName, string> = projectRegistry((a) => a.envVar);
export const PROVIDER_CAPABILITIES: Record<ProviderName, ProviderCapabilities> = projectRegistry(
  (a) => a.capabilities
);
export const PROVIDER_DISPLAY_NAMES: Record<ProviderName, string> = projectRegistry(
  (a) => a.displayName
);
export const PROVIDER_BASE_URL_PROMPTS: Record<ProviderName, string | undefined> = projectRegistry(
  (a) => a.baseUrlPromptMessage
);

/** `{ name, value }[]` shape consumed directly by the CLI wizard's `select()` prompt. */
export const PROVIDER_CHOICES: { name: string; value: ProviderName }[] = (
  Object.keys(providerRegistry) as ProviderName[]
).map((value) => ({ name: PROVIDER_DISPLAY_NAMES[value], value }));

/** Returns an error message string if the config is invalid, or null if valid. */
export function validateLlmConfig(llm: LlmConfig): string | null {
  if (!llm.provider) return "provider is required";
  if (!llm.model) return "model is required";
  if (!llm.apiKeyEnv) return "apiKeyEnv is required";
  if (providerRegistry[llm.provider]?.capabilities.requiresBaseURL && !llm.baseURL) {
    return `baseURL is required for provider '${llm.provider}'`;
  }
  const apiKey = getEnv(llm.apiKeyEnv)?.trim();
  if (!apiKey) return `env var '${llm.apiKeyEnv}' is not set`;
  return null;
}

export function createModel(llm: LlmConfig): LanguageModel {
  // apiKeyEnv is optional on the unified LlmConfig (see config/schema.ts); the agent
  // path always needs one, so fail loud and actionable when it is missing here.
  if (!llm.apiKeyEnv)
    throw new Error(
      `apiKeyEnv is required for provider '${llm.provider}' — set it in your config (the env var NAME holding the key).`
    );
  const apiKey = getEnv(llm.apiKeyEnv)?.trim();
  if (!apiKey) throw new Error(`Missing env var: ${llm.apiKeyEnv}`);

  const adapter = providerRegistry[llm.provider];
  if (!adapter)
    throw new Error(
      `Unknown provider: ${llm.provider}. Set 'provider' in your LLM config to one of: ${Object.keys(providerRegistry).join(", ")}.`
    );
  // One source of truth for the baseURL rule: the capability flag drives it, so a
  // provider added with requiresBaseURL gets the actionable error for free.
  if (adapter.capabilities.requiresBaseURL && !llm.baseURL) {
    throw new Error(adapter.baseUrlError ?? `baseURL is required for provider '${llm.provider}'`);
  }
  const built = adapter.build({ apiKey, model: llm.model, baseURL: llm.baseURL });
  // The built model no longer carries the opfor provider name (openai-compatible
  // becomes "custom.chat"), so record it here for token-usage attribution.
  rememberModelIdentity(built, llm);
  return built;
}
