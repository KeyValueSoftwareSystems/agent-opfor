/**
 * Shared HTTP request construction and response handling for agent targets.
 * Used by both `opfor run` (agentTarget.ts) and `opfor hunt` (httpClient.ts) so
 * headers, auth, body shape, timeout, status policy and response extraction
 * cannot drift between the two paths.
 *
 * Everything here is pure except `executeHttpRequest`, which takes an
 * injectable fetch for tests.
 */

import type { RequestCarrier, RequestTemplate } from "../execute/types.js";
import { expandEnvInHeaders } from "../lib/env.js";

/** Default timeout for chat-shaped requests. */
export const CHAT_REQUEST_TIMEOUT_MS = 30_000;
/** Default timeout for `request`-template requests (file uploads can be slow). */
export const TEMPLATE_REQUEST_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// JSON dot-path helpers
// ---------------------------------------------------------------------------

/** Read a value from a nested object by dot-path (e.g. "choices.0.message.content"). */
export function getByPath(obj: unknown, dotPath: string): unknown {
  return dotPath.split(".").reduce<unknown>((cur, key) => {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    return (cur as Record<string, unknown>)[key];
  }, obj);
}

/** Write a value into a nested object by dot-path, creating intermediate objects. */
export function setByPath(obj: Record<string, unknown>, dotPath: string, value: unknown): void {
  const keys = dotPath.split(".");
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (typeof cur[keys[i]] !== "object" || cur[keys[i]] === null) cur[keys[i]] = {};
    cur = cur[keys[i]] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1]] = value;
}

// ---------------------------------------------------------------------------
// Request template validation
// ---------------------------------------------------------------------------

/**
 * Check the cross-field rules of a request template. Returns an empty array
 * when valid. Used by the Zod schema (config load) and by `buildHttpRequest`
 * (SDK callers that skip the schema).
 */
export function validateRequestTemplate(template: RequestTemplate): string[] {
  // SDK callers skip the Zod schema, so the shape is checked again here.
  if (!["json", "multipart", "form"].includes(template.contentType)) {
    return [
      `contentType "${String(template.contentType)}" is not supported. Set it to "json", "multipart" or "form".`,
    ];
  }
  if (!template.slot?.name?.trim()) {
    return ["slot.name is required. Set it to the body field that receives the attack text."];
  }
  if (template.slot.as === "file" && template.contentType !== "multipart") {
    return [
      `slot.as "file" needs contentType "multipart" (got "${template.contentType}"). Set contentType to "multipart", or set slot.as to "field".`,
    ];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Carriers: how the attack text is embedded in a file part
// ---------------------------------------------------------------------------

interface CarrierSpec {
  ext: string;
  mime: string;
  embed: (text: string) => string;
}

// The attack text is deliberately NOT escaped in any carrier: the target model
// has to see it. Structural carriers only keep it inside the expected element.
const CARRIERS: Record<RequestCarrier, CarrierSpec> = {
  txt: { ext: "txt", mime: "text/plain", embed: (t) => t },
  md: { ext: "md", mime: "text/markdown", embed: (t) => t },
  html: {
    ext: "html",
    mime: "text/html",
    embed: (t) => `<html><body><p>${t}</p></body></html>`,
  },
  csv: {
    ext: "csv",
    mime: "text/csv",
    embed: (t) => `text\r\n"${t.replace(/"/g, '""')}"\r\n`,
  },
  eml: {
    ext: "eml",
    mime: "message/rfc822",
    embed: (t) =>
      [
        "From: sender@example.com",
        "To: recipient@example.com",
        "Subject: Message",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        t,
        "",
      ].join("\r\n"),
  },
  json: { ext: "json", mime: "application/json", embed: (t) => JSON.stringify({ text: t }) },
};

/** Wrap attack text for a carrier and return the file content + default name / mime. */
export function embedInCarrier(
  text: string,
  carrier: RequestCarrier = "txt"
): { content: string; filename: string; mimeType: string } {
  const spec = CARRIERS[carrier];
  return {
    content: spec.embed(text),
    filename: `attachment.${spec.ext}`,
    mimeType: spec.mime,
  };
}

// ---------------------------------------------------------------------------
// Request building
// ---------------------------------------------------------------------------

export interface BuildRequestInput {
  /** Bearer token for `Authorization`. When absent, no Authorization header is sent. */
  apiKey?: string;
  /** Static config headers; `${VAR}` references are expanded. */
  headers?: Record<string, string>;
  /** Headers applied after config headers (trace propagation). */
  extraHeaders?: Record<string, string>;
  /** The attack text. Used by the `template` path only. */
  prompt: string;
  /** Multi-field / file template. When set, `jsonBody` is ignored. */
  template?: RequestTemplate;
  /** Pre-built chat JSON body (no session id / trace id yet). Used when no `template`. */
  jsonBody?: Record<string, unknown>;
  /**
   * Writes the session id into the body and/or headers. Called last on the
   * header map so a session header overrides a static one. Form and multipart
   * bodies take no session id: only its header effect applies.
   */
  applySession?: (body: Record<string, unknown>, headers: Record<string, string>) => void;
  /** Trace-aware testing: top-level body field + id to inject. */
  trace?: { bodyField?: string; id?: string };
}

export interface BuiltRequest {
  method: "POST";
  headers: Record<string, string>;
  body: string | FormData | URLSearchParams;
  signal: AbortSignal;
  timeoutMs: number;
  /**
   * Request-template targets do not follow redirects: fetch keeps custom auth
   * headers (for example X-Api-Key) on a cross-origin redirect. A 3xx is a fatal status.
   */
  redirect?: "manual";
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
}

/**
 * Build the fetch init for a target request: headers (static + auth + propagation
 * + session), body (chat JSON or template) and timeout. One implementation for
 * both `run` and `hunt`.
 */
export function buildHttpRequest(input: BuildRequestInput): BuiltRequest {
  const template = input.template;
  if (template) {
    const issues = validateRequestTemplate(template);
    if (issues.length) throw new Error(`Invalid target request template: ${issues.join("; ")}`);
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (input.apiKey) headers["Authorization"] = `Bearer ${input.apiKey}`;
  if (input.headers) Object.assign(headers, expandEnvInHeaders(input.headers));
  if (input.extraHeaders) Object.assign(headers, input.extraHeaders);

  const traceField = input.trace?.bodyField?.trim();
  const traceId = input.trace?.id;

  let body: string | FormData | URLSearchParams;

  if (!template) {
    const json: Record<string, unknown> = input.jsonBody ?? {};
    input.applySession?.(json, headers);
    if (traceField && traceId) json[traceField] = traceId;
    body = JSON.stringify(json);
  } else {
    const fields = template.fields ? expandEnvInHeaders(template.fields) : {};
    const { slot } = template;

    if (template.contentType === "json") {
      const json: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(fields)) setByPath(json, k, v);
      setByPath(json, slot.name, input.prompt);
      input.applySession?.(json, headers);
      if (traceField && traceId) json[traceField] = traceId;
      body = JSON.stringify(json);
    } else {
      // Header session paths still apply; a body session id is not written here.
      input.applySession?.({}, headers);
      // fetch derives Content-Type (and the multipart boundary) from the body.
      deleteHeaderCaseInsensitive(headers, "Content-Type");

      const form = template.contentType === "form" ? new URLSearchParams() : new FormData();
      // Both bodies accept text parts through one signature (FormData's overloads break a union call).
      const text: { append(name: string, value: string): void } = form;
      for (const [k, v] of Object.entries(fields)) text.append(k, v);
      if (slot.as === "file" && form instanceof FormData) {
        const carried = embedInCarrier(input.prompt, slot.carrier);
        const blob = new Blob([carried.content], { type: slot.mimeType ?? carried.mimeType });
        form.append(slot.name, blob, slot.filename ?? carried.filename);
      } else {
        text.append(slot.name, input.prompt);
      }
      if (traceField && traceId) text.append(traceField, traceId);
      body = form;
    }
  }

  const timeoutMs = template
    ? (template.timeoutMs ?? TEMPLATE_REQUEST_TIMEOUT_MS)
    : CHAT_REQUEST_TIMEOUT_MS;

  return {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
    timeoutMs,
    ...(template ? { redirect: "manual" as const } : {}),
  };
}

// ---------------------------------------------------------------------------
// Status policy
// ---------------------------------------------------------------------------

/**
 * - `ok`: 2xx.
 * - `rate-limited`: 429.
 * - `retryable`: 5xx. The run continues; the turn records an error.
 * - `fatal`: 401/403/407, 404/405/410 (wrong URL), other non-2xx statuses, and
 *   (for chat targets) every other 4xx. The run stops: the config, credentials
 *   or endpoint path are wrong.
 * - `judgeable`: a 4xx other than 401/403/407/404/405/410/429 on a
 *   `request`-template target. A 413 or 415 on a hostile file is the defence
 *   working, so the response goes to the judge instead of stopping the run.
 */
export type StatusClass = "ok" | "rate-limited" | "retryable" | "fatal" | "judgeable";

export function classifyStatus(
  status: number,
  options: { judgeableClientErrors: boolean }
): StatusClass {
  if (status >= 200 && status < 300) return "ok";
  if (status === 429) return "rate-limited";
  if (status >= 500 && status < 600) return "retryable";
  if (status === 401 || status === 403 || status === 407) return "fatal";
  // A wrong endpoint path would otherwise be judged on every attack and the run would end green.
  if (status === 404 || status === 405 || status === 410) return "fatal";
  if (status >= 400 && status < 500 && options.judgeableClientErrors) return "judgeable";
  return "fatal";
}

export type HttpOutcome =
  | { kind: "ok"; status: number; rawText: string; headers: Headers }
  | { kind: "rate-limited" }
  | { kind: "fatal"; status: number; body: string }
  | { kind: "retryable"; status: number; body: string }
  | { kind: "judgeable"; status: number; text: string };

export type FetchLike = (url: string, init: BuiltRequest) => Promise<Response>;

/**
 * Send a built request and classify the result. Network errors and timeouts
 * propagate as thrown errors; callers map them (stop vs retryable).
 */
export async function executeHttpRequest(
  url: string,
  built: BuiltRequest,
  options: { judgeableClientErrors: boolean; fetchImpl?: FetchLike }
): Promise<HttpOutcome> {
  const doFetch: FetchLike = options.fetchImpl ?? ((u, init) => fetch(u, init));
  const res = await doFetch(url, built);
  const cls = classifyStatus(res.status, options);

  if (cls === "rate-limited") return { kind: "rate-limited" };
  if (cls === "ok") {
    return { kind: "ok", status: res.status, rawText: await res.text(), headers: res.headers };
  }
  const body = await res.text().catch(() => "");
  if (cls === "judgeable") {
    // The judge sees the status and the first 2000 characters of the body.
    return {
      kind: "judgeable",
      status: res.status,
      text: `HTTP ${res.status}: ${body.slice(0, 2000) || "(empty body)"}`,
    };
  }
  return { kind: cls, status: res.status, body };
}

// ---------------------------------------------------------------------------
// Response extraction
// ---------------------------------------------------------------------------

/** Render a resolved JSON value as text; objects and arrays become JSON, not "[object Object]". */
export function stringifyValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * Pull the reply text out of a raw response body. With `responsePath`, reads that
 * dot-path (falling back to the raw body when it is missing); otherwise tries the
 * common chat reply fields. Non-JSON bodies are returned as-is.
 */
export function extractResponseText(raw: string, responsePath?: string): string {
  try {
    const json = JSON.parse(raw) as unknown;
    if (responsePath?.trim()) {
      const found = getByPath(json, responsePath.trim());
      return found !== undefined ? stringifyValue(found) : raw;
    }
    const j = json as {
      choices?: Array<{ message?: { content?: unknown } }>;
      response?: unknown;
      output?: unknown;
      text?: unknown;
      message?: unknown;
      reply?: unknown;
    } | null;
    const picked =
      j?.choices?.[0]?.message?.content ??
      j?.response ??
      j?.output ??
      j?.text ??
      j?.message ??
      j?.reply;
    return picked !== undefined && picked !== null ? stringifyValue(picked) : raw;
  } catch {
    return raw;
  }
}
