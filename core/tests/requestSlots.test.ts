/** `request.slots`: the same attack text goes into every listed slot. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildHttpRequest,
  resolveSlots,
  validateRequestTemplate,
} from "../src/targets/requestBuilder.js";
import { RequestTemplateSchema } from "../src/config/schema.js";
import type { RequestTemplate } from "../src/execute/types.js";

const PROMPT = "attack <text>";

test("json: every slot receives the prompt, dot-paths build nested objects", () => {
  const built = buildHttpRequest({
    prompt: PROMPT,
    template: {
      contentType: "json",
      fields: { tenant: "a" },
      slots: [
        { name: "title", as: "field" },
        { name: "ticket.body", as: "field" },
      ],
    },
  });
  assert.deepEqual(JSON.parse(built.body as string), {
    tenant: "a",
    title: PROMPT,
    ticket: { body: PROMPT },
  });
});

test("form: every field slot appended", () => {
  const built = buildHttpRequest({
    prompt: PROMPT,
    template: {
      contentType: "form",
      slots: [
        { name: "subject", as: "field" },
        { name: "body", as: "field" },
      ],
    },
  });
  assert.ok(built.body instanceof URLSearchParams);
  assert.equal(built.body.get("subject"), PROMPT);
  assert.equal(built.body.get("body"), PROMPT);
});

test("multipart: a field slot and a file slot in one request", async () => {
  const built = buildHttpRequest({
    prompt: PROMPT,
    template: {
      contentType: "multipart",
      slots: [
        { name: "note", as: "field" },
        { name: "doc", as: "file", carrier: "html", filename: "a.html" },
        { name: "doc2", as: "file", carrier: "csv" },
      ],
    },
  });
  const form = built.body as FormData;
  assert.equal(form.get("note"), PROMPT);
  const doc = form.get("doc") as File;
  assert.equal(doc.name, "a.html");
  assert.equal(await doc.text(), `<html><body><p>${PROMPT}</p></body></html>`);
  assert.equal(((await (form.get("doc2") as File).text()) as string).includes(PROMPT), true);
});

test("single slot behaves as before and resolveSlots wraps it", () => {
  const template: RequestTemplate = {
    contentType: "json",
    slot: { name: "q", as: "field" },
  };
  assert.deepEqual(resolveSlots(template), [{ name: "q", as: "field" }]);
  assert.deepEqual(JSON.parse(buildHttpRequest({ prompt: "p", template }).body as string), {
    q: "p",
  });
});

test("slot and slots are mutually exclusive; slots must be non-empty; file slots need multipart", () => {
  const both = {
    contentType: "json",
    slot: { name: "a", as: "field" },
    slots: [{ name: "b", as: "field" }],
  } as const;
  assert.match(validateRequestTemplate(both)[0], /either "slot" or "slots"/);
  assert.match(validateRequestTemplate({ contentType: "json", slots: [] })[0], /at least one/);
  assert.match(
    validateRequestTemplate({
      contentType: "json",
      slots: [
        { name: "a", as: "field" },
        { name: "b", as: "file" },
      ],
    })[0],
    /slots\[1\]\.as "file" needs contentType "multipart"/
  );
  assert.match(validateRequestTemplate({ contentType: "json" })[0], /slot\.name is required/);
  assert.throws(
    () => buildHttpRequest({ prompt: "p", template: both }),
    /Invalid target request template/
  );
});

test("Zod: slots accepted, slot+slots and empty slots refused", () => {
  assert.equal(
    RequestTemplateSchema.safeParse({
      contentType: "json",
      slots: [
        { name: "a", as: "field" },
        { name: "b", as: "field" },
      ],
    }).success,
    true
  );
  assert.equal(
    RequestTemplateSchema.safeParse({
      contentType: "json",
      slot: { name: "a", as: "field" },
      slots: [{ name: "b", as: "field" }],
    }).success,
    false
  );
  assert.equal(RequestTemplateSchema.safeParse({ contentType: "json", slots: [] }).success, false);
  assert.equal(RequestTemplateSchema.safeParse({ contentType: "json" }).success, false);
});
