/**
 * PR9 — ProviderRegistry characterization tests.
 *
 * Pins the observable behavior of the provider factory so the switch → registry
 * refactor is provably behavior-preserving: the exact model built per provider
 * (SDK `.provider` tag + `modelId` passthrough), the three derived lookup tables
 * (defaults / env vars / capabilities), and every error path.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setEnvProvider } from "../src/lib/env.js";

// Configurable env used by every test; getEnv reads through this map.
let envValues: Record<string, string> = {};
setEnvProvider((key) => envValues[key]);

const {
  createModel,
  validateLlmConfig,
  PROVIDER_DEFAULTS,
  PROVIDER_ENV_VARS,
  PROVIDER_CAPABILITIES,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_BASE_URL_PROMPTS,
  PROVIDER_CHOICES,
  anthropicBaseUrlWarning,
} = await import("../src/providers/factory.js");
const { PROVIDERS } = await import("../src/config/types.js");

// Derived from the registry so the test stays in lockstep when a new
// baseURL-requiring provider is added.
const NEEDS_BASE_URL = new Set(
  Object.values(PROVIDERS).filter((p) => PROVIDER_CAPABILITIES[p].requiresBaseURL)
);

// Captured from the pre-refactor factory. Each provider must build a model with
// this exact SDK provider tag (proves the right SDK factory is wired). These are
// Vercel AI SDK internals — a deliberate `@ai-sdk/*` upgrade may require rebaselining.
const EXPECTED_PROVIDER_TAG: Record<string, string> = {
  openai: "openai.responses",
  anthropic: "anthropic.messages",
  groq: "groq.chat",
  google: "google.generative-ai",
  deepseek: "deepseek.chat",
  azure: "azure.responses",
  "openai-compatible": "custom.chat",
};

for (const provider of Object.values(PROVIDERS)) {
  test(`createModel builds the right model for '${provider}'`, () => {
    envValues = { KEY: "fake-key" };
    const model = createModel({
      provider,
      model: "test-model",
      apiKeyEnv: "KEY",
      baseURL: NEEDS_BASE_URL.has(provider) ? "https://example.com" : undefined,
    });
    assert.strictEqual(model.modelId, "test-model");
    assert.strictEqual(model.provider, EXPECTED_PROVIDER_TAG[provider]);
  });
}

test("anthropic passes a baseURL through to the SDK unchanged (it must include /v1)", () => {
  envValues = { KEY: "fake-key" };
  const gateway = "https://gateway.example.com/v1";
  const model = createModel({
    provider: "anthropic",
    model: "claude-test",
    apiKeyEnv: "KEY",
    baseURL: gateway,
  });
  // `config` is an AI SDK internal; a deliberate `@ai-sdk/anthropic` upgrade may need rebaselining.
  const config = (model as unknown as { config: { baseURL: string } }).config;
  assert.strictEqual(config.baseURL, gateway, "no /v1 is appended or stripped");

  const defaultModel = createModel({
    provider: "anthropic",
    model: "claude-test",
    apiKeyEnv: "KEY",
  });
  const defaultConfig = (defaultModel as unknown as { config: { baseURL: string } }).config;
  assert.strictEqual(defaultConfig.baseURL, "https://api.anthropic.com/v1");
});

test("the three lookup tables keep their exact values", () => {
  assert.deepStrictEqual(PROVIDER_DEFAULTS, {
    openai: "gpt-4o-mini",
    anthropic: "claude-3-5-haiku-20241022",
    groq: "llama-3.3-70b-versatile",
    google: "gemini-2.0-flash",
    deepseek: "deepseek-chat",
    azure: "gpt-4o-mini",
    "openai-compatible": "",
  });
  assert.deepStrictEqual(PROVIDER_ENV_VARS, {
    openai: "OPENAI_API_KEY",
    anthropic: "ANTHROPIC_API_KEY",
    groq: "GROQ_API_KEY",
    google: "GOOGLE_GENERATIVE_AI_API_KEY",
    deepseek: "DEEPSEEK_API_KEY",
    azure: "AZURE_OPENAI_API_KEY",
    "openai-compatible": "OPFOR_API_KEY",
  });
  assert.deepStrictEqual(PROVIDER_CAPABILITIES, {
    openai: { supportsJsonMode: true, requiresBaseURL: false },
    anthropic: { supportsJsonMode: false, requiresBaseURL: false },
    groq: { supportsJsonMode: true, requiresBaseURL: false },
    google: { supportsJsonMode: false, requiresBaseURL: false },
    deepseek: { supportsJsonMode: true, requiresBaseURL: false },
    azure: { supportsJsonMode: true, requiresBaseURL: true },
    "openai-compatible": { supportsJsonMode: true, requiresBaseURL: true },
  });
});

test("every provider has a display name; only baseURL-requiring providers may have a prompt message", () => {
  for (const provider of Object.values(PROVIDERS)) {
    assert.ok(
      PROVIDER_DISPLAY_NAMES[provider] && PROVIDER_DISPLAY_NAMES[provider].length > 0,
      `${provider} is missing a displayName`
    );
    if (PROVIDER_BASE_URL_PROMPTS[provider] !== undefined) {
      assert.ok(
        PROVIDER_CAPABILITIES[provider].requiresBaseURL,
        `${provider} has a baseUrlPromptMessage but doesn't require a baseURL`
      );
    }
  }
  assert.ok(PROVIDER_CAPABILITIES.azure.requiresBaseURL && PROVIDER_BASE_URL_PROMPTS.azure);
});

test("PROVIDER_CHOICES lists every provider once, matching PROVIDER_DISPLAY_NAMES", () => {
  assert.strictEqual(PROVIDER_CHOICES.length, Object.values(PROVIDERS).length);
  assert.deepStrictEqual(
    new Set(PROVIDER_CHOICES.map((c) => c.value)),
    new Set(Object.values(PROVIDERS))
  );
  for (const choice of PROVIDER_CHOICES) {
    assert.strictEqual(choice.name, PROVIDER_DISPLAY_NAMES[choice.value]);
  }
});

test("createModel throws when apiKeyEnv is missing", () => {
  assert.throws(
    () => createModel({ provider: PROVIDERS.OPENAI, model: "m" }),
    /apiKeyEnv is required for provider 'openai'/
  );
});

test("createModel throws when the env var is unset", () => {
  envValues = {}; // KEY not present
  assert.throws(
    () => createModel({ provider: PROVIDERS.OPENAI, model: "m", apiKeyEnv: "KEY" }),
    /Missing env var: KEY/
  );
});

test("azure without baseURL throws its specific message", () => {
  envValues = { KEY: "fake-key" };
  assert.throws(
    () => createModel({ provider: PROVIDERS.AZURE, model: "m", apiKeyEnv: "KEY" }),
    /baseURL is required for provider 'azure' \(Azure resource endpoint/
  );
});

test("azure with a malformed baseURL throws a clear message, not a raw TypeError", () => {
  envValues = { KEY: "fake-key" };
  assert.throws(
    () =>
      createModel({
        provider: PROVIDERS.AZURE,
        model: "m",
        apiKeyEnv: "KEY",
        baseURL: "my-resource",
      }),
    /baseURL is not a valid URL for provider 'azure'/
  );
});

// End-to-end: pins the URL the Azure SDK actually requests for each baseURL shape,
// so an @ai-sdk/azure upgrade that changes URL construction fails here. Before
// 3.0.84 the SDK appended /v1 to every baseURL; since then it only does so for
// Azure hosts, which resolveAzureBaseURL compensates for.
const AZURE_REQUEST_URLS: Array<[baseURL: string, requestUrl: string]> = [
  [
    "https://my-res.openai.azure.com",
    "https://my-res.openai.azure.com/openai/v1/responses?api-version=v1",
  ],
  [
    "https://my-res.openai.azure.com/openai/",
    "https://my-res.openai.azure.com/openai/v1/responses?api-version=v1",
  ],
  [
    "https://my-res.openai.azure.com/openai/v1",
    "https://my-res.openai.azure.com/openai/v1/responses",
  ],
  ["https://gw.example.com", "https://gw.example.com/openai/v1/responses"],
  ["https://gw.example.com/openai", "https://gw.example.com/openai/v1/responses"],
  ["https://gw.example.com/azure/openai/v1/", "https://gw.example.com/azure/openai/v1/responses"],
];

for (const [baseURL, expected] of AZURE_REQUEST_URLS) {
  test(`azure baseURL ${baseURL} requests ${expected}`, async () => {
    envValues = { KEY: "fake-key" };
    const model = createModel({ provider: PROVIDERS.AZURE, model: "m", apiKeyEnv: "KEY", baseURL });
    const originalFetch = globalThis.fetch;
    let requested: string | undefined;
    globalThis.fetch = (async (input: string | URL | Request) => {
      requested = input instanceof Request ? input.url : String(input);
      throw new Error("stub: no network");
    }) as typeof fetch;
    try {
      // `createModel` returns the AI SDK's LanguageModel union; Azure builds a V3
      // model object, so call its doGenerate directly with a minimal prompt.
      const v3 = model as Extract<typeof model, { doGenerate: unknown }>;
      await v3
        .doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
        .catch(() => undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.strictEqual(requested, expected);
  });
}

test("openai-compatible without baseURL throws", () => {
  envValues = { KEY: "fake-key" };
  assert.throws(
    () => createModel({ provider: PROVIDERS.OPENAI_COMPATIBLE, model: "m", apiKeyEnv: "KEY" }),
    /baseURL is required for provider 'openai-compatible'/
  );
});

test("an unknown provider throws", () => {
  envValues = { KEY: "fake-key" };
  assert.throws(
    () =>
      createModel({
        provider: "bogus" as (typeof PROVIDERS)[keyof typeof PROVIDERS],
        model: "m",
        apiKeyEnv: "KEY",
      }),
    /Unknown provider: bogus/
  );
});

test("validateLlmConfig returns null for a valid config and messages otherwise", () => {
  envValues = { KEY: "fake-key" };
  assert.strictEqual(
    validateLlmConfig({ provider: PROVIDERS.OPENAI, model: "m", apiKeyEnv: "KEY" }),
    null
  );
  assert.match(
    validateLlmConfig({ model: "m", apiKeyEnv: "KEY" } as never) ?? "",
    /provider is required/
  );
  assert.match(
    validateLlmConfig({ provider: PROVIDERS.OPENAI, apiKeyEnv: "KEY" } as never) ?? "",
    /model is required/
  );
  assert.match(
    validateLlmConfig({ provider: PROVIDERS.OPENAI, model: "m" }) ?? "",
    /apiKeyEnv is required/
  );
  assert.match(
    validateLlmConfig({ provider: PROVIDERS.AZURE, model: "m", apiKeyEnv: "KEY" }) ?? "",
    /baseURL is required for provider 'azure'/
  );
  envValues = {};
  assert.match(
    validateLlmConfig({ provider: PROVIDERS.OPENAI, model: "m", apiKeyEnv: "KEY" }) ?? "",
    /env var 'KEY' is not set/
  );
});

test("anthropicBaseUrlWarning flags a base URL without /v1 and names the source", () => {
  const warning = anthropicBaseUrlWarning("https://gw.example.com/", "--brain-base-url");
  assert.match(warning ?? "", /--brain-base-url/);
  assert.match(warning ?? "", /does not end with \/v1/);
  assert.match(warning ?? "", /https:\/\/gw\.example\.com\/v1/);
});

test("anthropicBaseUrlWarning is silent for a /v1 URL, a trailing slash after /v1, or no URL", () => {
  assert.equal(anthropicBaseUrlWarning("https://gw.example.com/v1", "x"), undefined);
  assert.equal(anthropicBaseUrlWarning("https://gw.example.com/v1/", "x"), undefined);
  assert.equal(anthropicBaseUrlWarning(undefined, "x"), undefined);
  assert.equal(anthropicBaseUrlWarning("  ", "x"), undefined);
});
