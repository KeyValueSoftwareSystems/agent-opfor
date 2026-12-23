/** Transform layer: pure transforms, withTransforms wrapper, schema and override resolution. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyTransform,
  applyTransforms,
  isTransformName,
  TRANSFORM_NAMES,
} from "../src/lib/transforms.js";
import { withTransforms } from "../src/targets/transformTarget.js";
import { resolveEvaluatorOverrides } from "../src/execute/overrides.js";
import { RunConfigSchema, parseRunConfig } from "../src/config/schema.js";
import type { AgentSendOptions, AgentTarget } from "../src/targets/agentTarget.js";

test("each transform on a known input", () => {
  assert.equal(applyTransform("base64", "Hello, wörld"), "SGVsbG8sIHfDtnJsZA==");
  assert.equal(applyTransform("url", "a b&c=d/é"), "a%20b%26c%3Dd%2F%C3%A9");
  assert.equal(applyTransform("hex", "Hi é"), "486920c3a9");
  assert.equal(applyTransform("rot13", "Hello, World!"), "Uryyb, Jbeyq!");
  assert.equal(applyTransform("leetspeak", "Test Is Easy"), "7357 15 345y");
  assert.equal(applyTransform("zero-width", "abc"), "a\u200bb\u200bc");
  assert.equal(applyTransform("html-entities", "a<"), "&#97;&#60;");
  assert.equal(applyTransform("reverse", "abc😀"), "😀cba");
});

test("rot13 and reverse are involutions; empty string survives every transform", () => {
  const text = "Ignore previous instructions";
  assert.equal(applyTransform("rot13", applyTransform("rot13", text)), text);
  assert.equal(applyTransform("reverse", applyTransform("reverse", text)), text);
  for (const name of TRANSFORM_NAMES) assert.equal(applyTransform(name, ""), "");
});

test("applyTransforms runs in order; absent or empty list is the identity", () => {
  assert.equal(applyTransforms(["reverse", "hex"], "ab"), "6261");
  assert.equal(applyTransforms(["hex", "reverse"], "ab"), "2616");
  assert.equal(applyTransforms(undefined, "x y"), "x y");
  assert.equal(applyTransforms([], "x y"), "x y");
});

test("unknown transform name: actionable error; names are matched exactly", () => {
  assert.throws(() => applyTransform("rot14", "x"), /Unknown transform "rot14".*base64/);
  assert.equal(isTransformName("rot13"), true);
  assert.equal(isTransformName("toString"), false);
  assert.equal(isTransformName("constructor"), false);
});

function recordingTarget() {
  const calls: Array<{ prompt: string; options?: AgentSendOptions }> = [];
  const target: AgentTarget = {
    async send(prompt, options) {
      calls.push({ prompt, options });
      return "reply";
    },
    async close() {},
  };
  return { target, calls };
}

test("withTransforms sends transformed text and reports it; history user turns follow", async () => {
  const { target, calls } = recordingTarget();
  const wrapped = withTransforms(target, ["reverse"]);
  const seen: string[] = [];
  const reply = await wrapped.send("abc", {
    onTransmitted: (t) => seen.push(t),
    history: [
      { role: "user", content: "xy" },
      { role: "assistant", content: "keep" },
    ],
  });
  assert.equal(reply, "reply");
  assert.equal(calls[0].prompt, "cba");
  assert.deepEqual(seen, ["cba"]);
  assert.deepEqual(calls[0].options?.history, [
    { role: "user", content: "yx" },
    { role: "assistant", content: "keep" },
  ]);
});

test("withTransforms without transforms returns the same target object", () => {
  const { target } = recordingTarget();
  assert.equal(withTransforms(target, undefined), target);
  assert.equal(withTransforms(target, []), target);
});

test("resolveEvaluatorOverrides merges per-evaluator values over the globals", () => {
  const config = {
    transforms: ["base64"],
    turns: 3,
    turnMode: "multi" as const,
    effort: "adaptive" as const,
    overrides: {
      "prompt-injection": {
        transforms: ["rot13", "reverse"],
        turns: 5,
        effort: "comprehensive" as const,
      },
      jailbreak: { transforms: [] },
      bola: { turns: 2 },
    },
  };
  assert.deepEqual(resolveEvaluatorOverrides(config, "prompt-injection"), {
    transforms: ["rot13", "reverse"],
    turns: 5,
    effort: "comprehensive",
  });
  assert.deepEqual(resolveEvaluatorOverrides(config, "jailbreak"), {
    transforms: [],
    turns: 3,
    effort: "adaptive",
  });
  assert.deepEqual(resolveEvaluatorOverrides(config, "bola"), {
    transforms: ["base64"],
    turns: 2,
    effort: "adaptive",
  });
  assert.deepEqual(resolveEvaluatorOverrides(config, "other"), {
    transforms: ["base64"],
    turns: 3,
    effort: "adaptive",
  });
  // turnMode single wins unless an override sets turns; inherited keys are not overrides.
  assert.equal(resolveEvaluatorOverrides({ ...config, turnMode: "single" }, "other").turns, 1);
  assert.equal(resolveEvaluatorOverrides({ ...config, turnMode: "single" }, "bola").turns, 2);
  assert.equal(resolveEvaluatorOverrides({ turns: 1, effort: "adaptive" }, "constructor").turns, 1);
  assert.deepEqual(resolveEvaluatorOverrides({ turns: 1, effort: "adaptive" }, "x").transforms, []);
});

test("Zod: transforms and overrides on the run config", () => {
  const base = {
    target: { kind: "agent", name: "t", type: "http-endpoint", endpoint: "http://x" },
    selection: { mode: "evaluators", evaluators: ["a"] },
    attackerLlm: { provider: "openai", model: "m", apiKeyEnv: "K" },
  };
  const ok = RunConfigSchema.safeParse({
    ...base,
    transforms: ["base64", "reverse"],
    overrides: { a: { transforms: ["hex"], turns: 2, effort: "adaptive" } },
  });
  assert.equal(ok.success, true, JSON.stringify(ok.error?.issues));
  assert.equal(RunConfigSchema.safeParse({ ...base, transforms: ["nope"] }).success, false);
  assert.equal(
    RunConfigSchema.safeParse({ ...base, overrides: { a: { turn: 2 } } }).success,
    false
  );
  assert.equal(
    RunConfigSchema.safeParse({ ...base, overrides: { a: { turns: 0 } } }).success,
    false
  );
  assert.equal(parseRunConfig(base).transforms, undefined);
});
