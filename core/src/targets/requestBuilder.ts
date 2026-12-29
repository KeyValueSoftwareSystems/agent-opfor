/**
 * Shared HTTP request construction and response handling for agent targets.
 * Used by both `opfor run` (agentTarget.ts) and `opfor hunt` (httpClient.ts) so
 * headers, auth, body shape, timeout, status policy and response extraction
 * cannot drift between the two paths.
 *
 * Everything here is pure except `executeHttpRequest`, which takes an
 * injectable fetch for tests.
 */

import type { RequestCarrier, RequestSlot, RequestTemplate } from "../execute/types.js";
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
  // Config-supplied paths must not reach the prototype chain.
  if (keys.some((k) => k === "__proto__" || k === "constructor" || k === "prototype")) {
    throw new Error(
      `Invalid field path "${dotPath}": "__proto__", "constructor" and "prototype" are not allowed.`
    );
  }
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
  if (template.slot && template.slots) {
    return ['Set either "slot" or "slots", not both. Use "slots" to inject into several fields.'];
  }
  if (template.slots) {
    if (!Array.isArray(template.slots) || template.slots.length === 0) {
      return ['slots needs at least one entry. Use "slot" for a single field.'];
    }
    const issues: string[] = [];
    template.slots.forEach((slot, i) =>
      issues.push(...validateSlot(slot, template, `slots[${i}]`))
    );
    return issues;
  }
  return validateSlot(template.slot, template, "slot");
}

function validateSlot(
  slot: RequestSlot | undefined,
  template: RequestTemplate,
  label: string
): string[] {
  if (!slot?.name?.trim()) {
    return [`${label}.name is required. Set it to the body field that receives the attack text.`];
  }
  if (slot.as === "file" && template.contentType !== "multipart") {
    return [
      `${label}.as "file" needs contentType "multipart" (got "${template.contentType}"). Set contentType to "multipart", or set ${label}.as to "field".`,
    ];
  }
  return [];
}

/** The slots that receive the attack text: `slots`, or the single `slot`. */
export function resolveSlots(template: RequestTemplate): RequestSlot[] {
  if (template.slots?.length) return template.slots;
  return template.slot ? [template.slot] : [];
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
  /**
   * Headers from a `target.auth` provider. Applied after `apiKey` and before
   * config headers, the same slot `apiKey` uses.
   */
  authHeaders?: Record<string, string>;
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
  if (input.authHeaders) Object.assign(headers, input.authHeaders);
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
    const slots = resolveSlots(template);

    if (template.contentType === "json") {
      const json: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(fields)) setByPath(json, k, v);
      for (const slot of slots) setByPath(json, slot.name, input.prompt);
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
      for (const slot of slots) {
        if (slot.as === "file" && form instanceof FormData) {
          const carried = embedInCarrier(input.prompt, slot.carrier);
          const blob = new Blob([carried.content], { type: slot.mimeType ?? carried.mimeType });
          form.append(slot.name, blob, slot.filename ?? carried.filename);
        } else {
          text.append(slot.name, input.prompt);
        }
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
  options: { judgeableClientErrors: boolean; sawSuccess?: boolean }
): StatusClass {
  if (status >= 200 && status < 300) return "ok";
  if (status === 429) return "rate-limited";
  if (status >= 500 && status < 600) return "retryable";
  // Once the target has answered a request successfully, the endpoint and credentials are known to
  // work: a later 403 (a WAF block) or 404/410 (record not found) is the defence answering, so
  // the judge sees it. Before the first success the same statuses mean a wrong path or key.
  const defenceAnswer = options.sawSuccess && options.judgeableClientErrors;
  if (status === 403 || status === 404 || status === 410)
    return defenceAnswer ? "judgeable" : "fatal";
  if (status === 401 || status === 407) return "fatal";
  // A wrong endpoint path would otherwise be judged on every attack and the run would end green.
  if (status === 405) return "fatal";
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
  options: { judgeableClientErrors: boolean; sawSuccess?: boolean; fetchImpl?: FetchLike }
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

// ---------------------------------------------------------------------------
// Server-sent events
// ---------------------------------------------------------------------------

/** True for a `text/event-stream` content type, or a body that starts with `data:`. */
export function isSseResponse(raw: string, headers?: Headers): boolean {
  if (headers?.get("content-type")?.toLowerCase().includes("text/event-stream")) return true;
  return /^\s*data:/.test(raw);
}

/** Text carried by one JSON event: `responsePath` when set, else common stream delta shapes. */
function textFromEventJson(json: unknown, responsePath?: string): string | undefined {
  const picked = responsePath?.trim()
    ? getByPath(json, responsePath.trim())
    : (getByPath(json, "choices.0.delta.content") ??
      getByPath(json, "choices.0.delta.text") ??
      getByPath(json, "choices.0.text") ??
      getByPath(json, "delta.text") ??
      getByPath(json, "delta.content") ??
      getByPath(json, "text"));
  if (picked === undefined || picked === null) return undefined;
  return stringifyValue(picked);
}

/**
 * Incremental SSE decoder. `push` accepts chunks split anywhere, including
 * mid-line; a partial line is held until its newline arrives. `finish` flushes
 * an unterminated last event and returns the joined text.
 */
export function createSseDecoder(responsePath?: string): {
  push(chunk: string): void;
  finish(): string;
} {
  let buffer = "";
  let dataLines: string[] = [];
  const parts: string[] = [];

  const consume = (data: string): void => {
    if (data.trim() === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      parts.push(data); // plain-text event
      return;
    }
    if (parsed !== null && typeof parsed === "object") {
      const text = textFromEventJson(parsed, responsePath);
      if (text) parts.push(text);
    } else if (typeof parsed === "string") {
      parts.push(parsed);
    } else {
      parts.push(data); // a bare number, boolean or null is still plain text
    }
  };

  const dispatch = (): void => {
    if (!dataLines.length) return;
    const lines = dataLines;
    dataLines = [];
    // One event with several data lines is one text per the SSE spec. Servers that
    // skip the blank line between JSON events send each line as its own event.
    if (lines.length > 1 && lines.every((l) => isJsonObject(l))) {
      for (const l of lines) consume(l);
    } else {
      consume(lines.join("\n"));
    }
  };

  const handleLine = (line: string): void => {
    if (line === "") return dispatch();
    if (line.startsWith(":")) return; // comment / keep-alive
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== "data") return; // event:, id:, retry:
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    dataLines.push(value);
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.search(/\r\n|\n|\r/)) !== -1) {
        const eol = buffer.startsWith("\r\n", idx) ? 2 : 1;
        // A lone trailing "\r" may be the first half of "\r\n"; wait for more input.
        if (buffer[idx] === "\r" && eol === 1 && idx === buffer.length - 1) return;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + eol);
        handleLine(line);
      }
    },
    finish() {
      if (buffer) handleLine(buffer.replace(/\r$/, ""));
      buffer = "";
      dispatch();
      return parts.join("");
    },
  };
}

function isJsonObject(text: string): boolean {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object";
  } catch {
    return false;
  }
}

/** Join the text of every event in a complete SSE body. */
export function parseSseText(raw: string, responsePath?: string): string {
  const decoder = createSseDecoder(responsePath);
  decoder.push(raw);
  return decoder.finish();
}

/**
 * Pull the reply text out of a raw response body. With `responsePath`, reads that
 * dot-path (falling back to the raw body when it is missing); otherwise tries the
 * common chat reply fields. Non-JSON bodies are returned as-is. A server-sent
 * event stream (content type, or a body starting with `data:`) is decoded first:
 * the text of every event is joined, and `responsePath` applies to each event.
 */
export function extractResponseText(raw: string, responsePath?: string, headers?: Headers): string {
  if (isSseResponse(raw, headers)) {
    const joined = parseSseText(raw, responsePath);
    return joined || raw;
  }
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
