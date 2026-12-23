/**
 * Shared HTTP target client primitives.
 * Used by both the core agent target and the autonomous runner.
 */

import type { RequestTemplate, SessionConfig, TargetAuthConfig } from "../execute/types.js";
import { executeWithAuth, getSharedAuthProvider } from "./auth.js";
import { buildHttpRequest, extractResponseText, getByPath, setByPath } from "./requestBuilder.js";

export const RATE_LIMIT_BACKOFF_MS = 5_000;

export interface HttpTargetMessage {
  role: "user" | "assistant";
  content: string;
}

export interface HttpTargetConfig {
  endpoint: string;
  apiKey?: string;
  /** Credential provider; when set it replaces `apiKey`. */
  auth?: TargetAuthConfig;
  headers?: Record<string, string>;
  mode: "stateless" | "stateful";
  promptPath?: string;
  responsePath?: string;
  sessionField?: string;
  session?: SessionConfig;
  model?: string;
  /** Multi-field / file request template. Replaces the chat body shape when set. */
  request?: RequestTemplate;
}

export interface HttpSendResult {
  response: string;
  isError: boolean;
  rateLimited: boolean;
  errorMessage?: string;
  /** Session id read from the response (server-owned targets only). */
  sessionId?: string;
}

// ---------------------------------------------------------------------------
// Session id handling. See core/src/execute/types.ts SessionConfig.
// ---------------------------------------------------------------------------

/**
 * How a session id flows for a target.
 * - `none`: no session id (stateless, or nothing configured).
 * - `client`: id is minted locally and sent every turn.
 * - `server`: turn 1 sends no id; the returned id is captured and echoed.
 */
export interface SessionPlan {
  mode: "none" | "client" | "server";
  send?: { in: "body" | "header"; name: string };
  receive?: { in: "body" | "header" | "set-cookie"; name?: string };
}

/** Input to {@link resolveSessionPlan}; covers both the run and autonomous config shapes. */
export interface SessionPlanSource {
  session?: SessionConfig;
  /** Legacy body-field alias (run path). */
  sessionIdField?: string;
  /** Legacy body-field alias (autonomous runner). */
  sessionField?: string;
  stateful?: boolean;
  mode?: "stateless" | "stateful";
}

/** Fold a target config into a {@link SessionPlan}; stateless targets resolve to `none`. */
export function resolveSessionPlan(source: SessionPlanSource): SessionPlan {
  const isStateless = source.stateful === false || source.mode === "stateless";
  if (isStateless) return { mode: "none" };

  const legacyName = source.sessionIdField?.trim() || source.sessionField?.trim();
  const send =
    source.session?.send ?? (legacyName ? { in: "body" as const, name: legacyName } : undefined);
  const receive = source.session?.receive;

  const mode = receive ? "server" : send ? "client" : "none";
  return { mode, send, receive };
}

/** Write the session id into a request per `plan.send`; the value overrides any static header. */
export function applySessionToRequest(
  body: Record<string, unknown>,
  headers: Record<string, string>,
  plan: SessionPlan,
  sessionId: string | undefined
): void {
  if (!sessionId || !plan.send) return;
  if (plan.send.in === "header") {
    headers[plan.send.name] = sessionId;
  } else {
    setByPath(body, plan.send.name, sessionId);
  }
}

/** Extract `name=value` (dropping attributes) for a given cookie, or the first cookie. */
function parseCookie(setCookie: string, name?: string): string | undefined {
  const pairs = setCookie
    .split(/,(?=[^;]+=)/) // split multiple Set-Cookie values folded into one header
    .map((c) => c.split(";", 1)[0].trim())
    .filter(Boolean);
  if (!pairs.length) return undefined;
  if (name?.trim()) {
    const match = pairs.find((p) => p.slice(0, p.indexOf("=")).trim() === name.trim());
    return match || undefined;
  }
  return pairs[0];
}

/**
 * Read a server-returned session id per `plan.receive`, or undefined if absent.
 * For `set-cookie` the value is the full `name=value` pair, ready to echo as a `Cookie` header.
 */
export function captureSessionFromResponse(
  rawBody: string,
  resHeaders: Headers,
  plan: SessionPlan
): string | undefined {
  const rx = plan.receive;
  if (!rx) return undefined;

  if (rx.in === "header") {
    return rx.name ? (resHeaders.get(rx.name) ?? undefined) || undefined : undefined;
  }
  if (rx.in === "set-cookie") {
    const raw =
      (typeof resHeaders.getSetCookie === "function"
        ? resHeaders.getSetCookie().join(", ")
        : undefined) ?? resHeaders.get("set-cookie");
    return raw ? parseCookie(raw, rx.name) : undefined;
  }
  // body dot-path
  if (!rx.name?.trim()) return undefined;
  try {
    const found = getByPath(JSON.parse(rawBody), rx.name.trim());
    return found !== undefined && found !== null ? String(found) : undefined;
  } catch {
    return undefined;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Build the request body for an OpenAI-shape stateless target. */
export function buildStatelessBody(
  prompt: string,
  history: HttpTargetMessage[],
  targetModel: string
): Record<string, unknown> {
  return {
    model: targetModel,
    messages: [...history, { role: "user", content: prompt }],
    temperature: 0.7,
    max_tokens: 800,
  };
}

/**
 * Generic HTTP send to a target endpoint.
 * Handles auth, timeout, 429 backoff, and response extraction. The request is
 * built by the same `buildHttpRequest` that `opfor run` uses.
 */
export async function httpSend(
  config: HttpTargetConfig,
  prompt: string,
  options: {
    history?: HttpTargetMessage[];
    sessionId?: string;
    extraHeaders?: Record<string, string>;
    /** Trace-aware testing: top-level body field to inject the trace id into. */
    traceIdBodyField?: string;
    /** The trace id value for `traceIdBodyField`. */
    traceId?: string;
  } = {}
): Promise<HttpSendResult> {
  const plan = resolveSessionPlan(config);

  let jsonBody: Record<string, unknown> | undefined;
  if (!config.request) {
    if (config.mode === "stateless") {
      if (config.promptPath?.trim()) {
        jsonBody = {};
        const transcript = [
          ...(options.history ?? []).map((m) => `${m.role}: ${m.content}`),
          `user: ${prompt}`,
        ].join("\n");
        setByPath(jsonBody, config.promptPath.trim(), transcript);
      } else {
        jsonBody = buildStatelessBody(prompt, options.history ?? [], config.model ?? "gpt-4o-mini");
      }
    } else {
      jsonBody = {};
      setByPath(jsonBody, config.promptPath?.trim() || "prompt", prompt);
    }
  }

  try {
    const authProvider = config.auth ? getSharedAuthProvider(config.auth) : undefined;
    const outcome = await executeWithAuth(
      config.endpoint,
      authProvider,
      (authHeaders) =>
        buildHttpRequest({
          apiKey: authProvider ? undefined : config.apiKey,
          authHeaders,
          headers: config.headers,
          extraHeaders: options.extraHeaders,
          prompt,
          template: config.request,
          jsonBody,
          applySession: (body, headers) =>
            applySessionToRequest(body, headers, plan, options.sessionId),
          trace: { bodyField: options.traceIdBodyField, id: options.traceId },
        }),
      { judgeableClientErrors: Boolean(config.request) }
    );

    switch (outcome.kind) {
      case "rate-limited":
        await sleep(RATE_LIMIT_BACKOFF_MS);
        return {
          response: "",
          isError: false,
          rateLimited: true,
          errorMessage: "HTTP 429 (rate limited)",
        };
      case "fatal":
      case "retryable":
        return {
          response: "",
          isError: true,
          rateLimited: false,
          errorMessage:
            `HTTP ${outcome.status}: ${outcome.body.slice(0, 300)}` +
            (outcome.kind === "fatal" && [404, 405, 410].includes(outcome.status)
              ? " (check the endpoint path)"
              : ""),
        };
      case "judgeable":
        return { response: outcome.text, isError: false, rateLimited: false };
      case "ok":
        return {
          response: extractResponseText(
            outcome.rawText,
            config.request?.responsePath ?? config.responsePath,
            outcome.headers
          ),
          isError: false,
          rateLimited: false,
          sessionId: captureSessionFromResponse(outcome.rawText, outcome.headers, plan),
        };
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { response: "", isError: true, rateLimited: false, errorMessage: message };
  }
}
