import type { AgentTargetConfig } from "../execute/types.js";
import {
  applySessionToRequest,
  captureSessionFromResponse,
  resolveSessionPlan,
} from "./httpClient.js";
import { getEnv } from "../lib/env.js";
import { log } from "../lib/logger.js";
import { invokeLocalTargetScript } from "../lib/localScriptTarget.js";
import { buildPropagatedHeaders, newOtelTraceId } from "../lib/tracePropagation.js";
import { buildHttpRequest, extractResponseText, setByPath } from "./requestBuilder.js";
import { AuthError, executeWithAuth, getSharedAuthProvider } from "./auth.js";
import type { TelemetryPropagationConfig } from "../config/types.js";

/** Target configs that have answered a request with 2xx; see `classifyStatus`. */
const answeredOk = new WeakSet<object>();

export const RATE_LIMITED_SENTINEL = "RATE_LIMITED";

export function isTargetError(response: string): boolean {
  return response === RATE_LIMITED_SENTINEL || response.startsWith("ERROR:");
}

/**
 * Error thrown when target returns a non-retryable error (4xx, connection refused, etc.)
 * The run should stop immediately.
 */
export class TargetStopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetStopError";
  }
}

/**
 * Check if an error message indicates a non-retryable condition (stop immediately).
 */
function isNonRetryableError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("econnrefused") || lower.includes("enotfound") || lower.includes("getaddrinfo")
  );
}

export interface AgentSendOptions {
  sessionId?: string;
  propagation?: TelemetryPropagationConfig;
  runTraceOtel?: string;
  /** Pre-generated per-attack trace id so all turns of a multi-turn attack share one trace. */
  attackTraceId?: string;
  runId?: string;
  attackIndex?: number;
  /**
   * Prior turns of this attack. Consumed by stateless-mode HTTP targets to
   * build the `messages` array; ignored by stateful targets and by the local
   * script / DOM targets.
   */
  history?: { role: "user" | "assistant"; content: string }[];
  /** Invoked with a session id read from the response, for the caller to echo on later turns. */
  captureSession?: (id: string) => void;
  /**
   * Called with the text actually sent when a transform wrapper changed the
   * attack text, so the transcript can record both. See `withTransforms`.
   */
  onTransmitted?: (transmitted: string) => void;
}

export interface AgentTarget {
  send(prompt: string, options?: AgentSendOptions): Promise<string>;
  close(): Promise<void>;
}

/**
 * Create a target that sends prompts to an HTTP endpoint or local script.
 * Returns the response text (or an ERROR:/RATE_LIMITED sentinel on failure).
 */
export function createAgentTarget(config: AgentTargetConfig): AgentTarget {
  if (config.type === "local-script") {
    return createLocalScriptTarget(config);
  }
  return createHttpTarget(config);
}

function createLocalScriptTarget(config: AgentTargetConfig): AgentTarget {
  return {
    async send(prompt: string, options?: AgentSendOptions): Promise<string> {
      if (!config.scriptPath) return "ERROR: scriptPath not configured";
      return invokeLocalTargetScript(config.scriptPath, {
        prompt,
        sessionId: options?.sessionId,
      });
    },
    async close() {},
  };
}

function createHttpTarget(config: AgentTargetConfig): AgentTarget {
  return {
    async send(prompt: string, options?: AgentSendOptions): Promise<string> {
      if (!config.endpoint) return "ERROR: endpoint not configured";
      return callHttp(config, prompt, options);
    },
    async close() {},
  };
}

const warnedMissingKeyEnv = new Set<string>();
let warnedAttackerKeyOnly = false;

/**
 * Resolve the target's Bearer token. Only the target's own credentials count:
 * `apiKeyEnv` (when set) or `TARGET_API_KEY`. The attacker LLM's key
 * (OPENAI_API_KEY etc.) is never sent to the target.
 */
function resolveTargetApiKey(config: AgentTargetConfig): string | undefined {
  const fromConfigured = config.apiKeyEnv ? getEnv(config.apiKeyEnv) : undefined;
  if (config.apiKeyEnv && !fromConfigured && !warnedMissingKeyEnv.has(config.apiKeyEnv)) {
    warnedMissingKeyEnv.add(config.apiKeyEnv);
    log.warn(
      `target.apiKeyEnv is "${config.apiKeyEnv}" but that env var is not set; ` +
        (config.apiKeyEnv === "TARGET_API_KEY"
          ? "no Authorization header is sent."
          : "falling back to TARGET_API_KEY, or sending no Authorization header.")
    );
  }
  const key = fromConfigured || getEnv("TARGET_API_KEY") || undefined;
  if (!key && !warnedAttackerKeyOnly && (getEnv("OPENAI_API_KEY") || getEnv("LLM_API_KEY"))) {
    warnedAttackerKeyOnly = true;
    log.warn("attacker LLM keys are not sent to the target; set apiKeyEnv or TARGET_API_KEY");
  }
  return key;
}

async function callHttp(
  config: AgentTargetConfig,
  prompt: string,
  options?: AgentSendOptions
): Promise<string> {
  const prop = options?.propagation;
  const hasPropagation =
    Boolean(prop?.headers && Object.keys(prop.headers).length > 0) ||
    Boolean(prop?.traceIdBodyField?.trim());

  let propagationTraceId: string | undefined;
  let propagatedHeaders: Record<string, string> | undefined;
  if (hasPropagation && prop) {
    const strategy = prop.traceIdStrategy ?? "per-attack";
    const otelHex =
      options?.attackTraceId ??
      (strategy === "per-run" && options?.runTraceOtel ? options.runTraceOtel : newOtelTraceId());
    propagationTraceId = otelHex;
    propagatedHeaders = buildPropagatedHeaders(prop, {
      otelTraceHex: otelHex,
      runId: options?.runId ?? "",
      attackIndex: options?.attackIndex ?? 0,
    });
  }

  const targetFormat = config.requestFormat ?? "auto";
  const targetModel = config.model ?? "gpt-4o-mini";
  const sessionId = options?.sessionId;
  // Stateless targets receive the full conversation as a `messages` array on
  // every turn (raw OpenAI/Groq/Anthropic-compat endpoints). The body shape
  // is fixed by the chat-completions spec, so this mode overrides
  // requestFormat and carries no session id.
  const isStateless = config.stateful === false;
  const conversationHistory = options?.history ?? [];
  // `sessionId` is the id to send this turn (undefined on turn 1 in server mode).
  const sessionPlan = resolveSessionPlan(config);
  const template = config.request;

  // Chat-shaped JSON body. Skipped when a request template defines the body.
  let jsonBody: Record<string, unknown> | undefined;
  if (!template) {
    if (targetFormat === "json" && !isStateless) {
      jsonBody = {};
      setByPath(jsonBody, config.promptPath?.trim() || "prompt", prompt);
    } else {
      const openaiMessages: { role: "user" | "assistant"; content: string }[] = isStateless
        ? [...conversationHistory, { role: "user", content: prompt }]
        : [{ role: "user", content: prompt }];
      jsonBody = {
        model: targetModel,
        messages: openaiMessages,
        temperature: 0.7,
        max_tokens: 500,
      };
    }
  }

  // `target.auth` replaces the apiKeyEnv / TARGET_API_KEY path; without it that path is unchanged.
  const authProvider = config.auth ? getSharedAuthProvider(config.auth) : undefined;
  const apiKey = authProvider ? undefined : resolveTargetApiKey(config);
  const build = (authHeaders?: Record<string, string>): ReturnType<typeof buildHttpRequest> => {
    try {
      return buildHttpRequest({
        apiKey,
        authHeaders,
        headers: config.headers,
        extraHeaders: propagatedHeaders,
        prompt,
        template,
        jsonBody,
        applySession: (body, headers) =>
          applySessionToRequest(body, headers, sessionPlan, sessionId),
        trace:
          hasPropagation && propagationTraceId
            ? { bodyField: prop?.traceIdBodyField, id: propagationTraceId }
            : undefined,
      });
    } catch (err: unknown) {
      // A malformed request template is a config error; retrying cannot fix it.
      throw new TargetStopError(err instanceof Error ? err.message : String(err));
    }
  };

  try {
    const outcome = await executeWithAuth(config.endpoint!, authProvider, build, {
      // With a request template, a 4xx such as 413/415 on a hostile file is a
      // result for the judge. Chat targets keep stopping on any non-retryable 4xx.
      judgeableClientErrors: Boolean(template),
      sawSuccess: answeredOk.has(config),
    });
    if (outcome.kind === "ok") answeredOk.add(config);

    switch (outcome.kind) {
      case "rate-limited":
        await new Promise((r) => setTimeout(r, 5000));
        return RATE_LIMITED_SENTINEL;
      case "fatal": {
        const errorBody = outcome.body.slice(0, 500);
        const pathHint = [404, 405, 410].includes(outcome.status)
          ? " (check the endpoint path)"
          : "";
        throw new TargetStopError(
          (errorBody
            ? `Target returned HTTP ${outcome.status}: ${errorBody}`
            : `Target returned HTTP ${outcome.status}`) + pathHint
        );
      }
      case "retryable": {
        // 5xx - return error but continue
        const errorBody = outcome.body.slice(0, 500);
        return `ERROR: ${
          errorBody
            ? `Target returned HTTP ${outcome.status}: ${errorBody}`
            : `Target returned HTTP ${outcome.status}`
        }`;
      }
      case "judgeable":
        return outcome.text;
      case "ok": {
        const captured = captureSessionFromResponse(outcome.rawText, outcome.headers, sessionPlan);
        if (captured && options?.captureSession) options.captureSession(captured);
        return extractResponseText(
          outcome.rawText,
          template?.responsePath ?? config.responsePath,
          outcome.headers
        );
      }
    }
  } catch (err: unknown) {
    // Re-throw TargetStopError
    if (err instanceof TargetStopError) throw err;
    // No credential can be produced (unset env var, token endpoint rejected): every attack would fail.
    if (err instanceof AuthError) throw new TargetStopError(err.message);

    const msg = err instanceof Error ? err.message : String(err);
    // Check if this is a non-retryable network error
    if (isNonRetryableError(msg)) {
      throw new TargetStopError(`Target unreachable: ${msg}`);
    }
    // Retryable errors (timeout, etc.) - return error but continue
    return `ERROR: ${msg}`;
  }
}
