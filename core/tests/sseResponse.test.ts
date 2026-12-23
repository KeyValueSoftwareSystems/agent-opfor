/**
 * Server-sent event responses: decoding in extractResponseText and the
 * incremental decoder. Non-SSE behaviour must stay identical.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createSseDecoder,
  executeHttpRequest,
  extractResponseText,
  isSseResponse,
  parseSseText,
  buildHttpRequest,
} from "../src/targets/requestBuilder.js";

const sse = (...events: string[]): string => events.map((e) => `data: ${e}\n\n`).join("");

const OPENAI_STREAM = sse(
  JSON.stringify({ choices: [{ delta: { role: "assistant" } }] }),
  JSON.stringify({ choices: [{ delta: { content: "Hel" } }] }),
  JSON.stringify({ choices: [{ delta: { content: "lo, " } }] }),
  JSON.stringify({ choices: [{ delta: { content: "world" }, finish_reason: null }] }),
  JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { total_tokens: 5 } }),
  "[DONE]"
);

test("OpenAI chat-completion stream: delta.content is joined, [DONE] and empty deltas ignored", () => {
  const headers = new Headers({ "content-type": "text/event-stream; charset=utf-8" });
  assert.equal(extractResponseText(OPENAI_STREAM, undefined, headers), "Hello, world");
});

test("detected from a body that starts with data: even without a content-type", () => {
  assert.equal(isSseResponse(OPENAI_STREAM), true);
  assert.equal(extractResponseText(OPENAI_STREAM), "Hello, world");
});

test("delta.text and text shapes; comments, event/id lines and non-JSON noise handled", () => {
  const body = [
    ": keep-alive",
    "event: content_block_delta",
    "id: 7",
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi "}}',
    "",
    'data: {"choices":[{"text":"there"}]}',
    "",
    'data: {"ping":true}',
    "",
  ].join("\n");
  assert.equal(parseSseText(body), "Hi there");
});

test("responsePath applies to each event's JSON", () => {
  const body = sse(
    JSON.stringify({ data: { chunk: "a" } }),
    JSON.stringify({ data: { chunk: "b" } }),
    JSON.stringify({ other: 1 })
  );
  assert.equal(extractResponseText(body, "data.chunk"), "ab");
});

test("plain-text data lines are concatenated; multi-line data in one event joined with a newline", () => {
  assert.equal(parseSseText("data: foo\n\ndata: bar\n\n"), "foobar");
  assert.equal(parseSseText("data: line1\ndata: line2\n\n"), "line1\nline2");
});

test("JSON events without blank lines between them are not merged into one", () => {
  const body = 'data: {"text":"a"}\ndata: {"text":"b"}\n';
  assert.equal(parseSseText(body), "ab");
});

test("CRLF line endings and an unterminated final event", () => {
  const body = 'data: {"text":"x"}\r\n\r\ndata: {"text":"y"}';
  assert.equal(parseSseText(body), "xy");
});

test("stream split mid-line decodes the same as the whole body", () => {
  const whole = parseSseText(OPENAI_STREAM);
  // Every split position, including inside "data:", inside JSON and between \r and \n.
  for (const input of [OPENAI_STREAM, OPENAI_STREAM.replace(/\n/g, "\r\n")]) {
    for (let cut = 1; cut < input.length; cut += 1) {
      const decoder = createSseDecoder();
      decoder.push(input.slice(0, cut));
      decoder.push(input.slice(cut));
      assert.equal(decoder.finish(), whole, `cut at ${cut}`);
    }
  }
  // Three-way split inside one data line.
  const d = createSseDecoder();
  d.push('data: {"choices":[{"delta":{"con');
  d.push('tent":"par');
  d.push('tial"}}]}\n\n');
  assert.equal(d.finish(), "partial");
});

test("an SSE body with no extractable text falls back to the raw body", () => {
  const body = sse(JSON.stringify({ usage: { total_tokens: 1 } }), "[DONE]");
  assert.equal(extractResponseText(body), body);
});

test("non-SSE behaviour is unchanged", () => {
  const json = JSON.stringify({ choices: [{ message: { content: "plain" } }] });
  assert.equal(extractResponseText(json), "plain");
  assert.equal(
    extractResponseText(json, undefined, new Headers({ "content-type": "application/json" })),
    "plain"
  );
  assert.equal(extractResponseText("just text"), "just text");
  assert.equal(extractResponseText('{"a":{"b":"c"}}', "a.b"), "c");
});

test("executeHttpRequest ok outcome carries headers so the SSE content-type is seen", async () => {
  const built = buildHttpRequest({ prompt: "hi", jsonBody: { prompt: "hi" } });
  const outcome = await executeHttpRequest("http://x.test/", built, {
    judgeableClientErrors: false,
    fetchImpl: async () =>
      new Response(OPENAI_STREAM, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  });
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(extractResponseText(outcome.rawText, undefined, outcome.headers), "Hello, world");
});
