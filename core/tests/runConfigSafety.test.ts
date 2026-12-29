import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRunConfig } from "../src/config/schema.js";

const base = {
  target: { kind: "agent", name: "t", type: "http-endpoint", endpoint: "http://localhost:1/x" },
  selection: { mode: "suite", suite: "quick-smoke" },
  attackerLlm: { provider: "openai", model: "gpt-4o-mini" },
};

test("config without environment or rateLimit still parses", () => {
  const c = parseRunConfig(base);
  assert.equal(c.environment, undefined);
  assert.equal(c.rateLimit, undefined);
});

test("environment accepts the three labels", () => {
  for (const environment of ["test", "staging", "production"]) {
    assert.equal(parseRunConfig({ ...base, environment }).environment, environment);
  }
});

test("environment rejects other values", () => {
  assert.throws(() => parseRunConfig({ ...base, environment: "prod" }), /environment/);
});

test("rateLimit accepts a positive integer", () => {
  const c = parseRunConfig({ ...base, rateLimit: { requestsPerMinute: 30 } });
  assert.deepEqual(c.rateLimit, { requestsPerMinute: 30 });
});

test("rateLimit rejects zero, negative, fractional and unknown keys", () => {
  for (const rateLimit of [
    { requestsPerMinute: 0 },
    { requestsPerMinute: -1 },
    { requestsPerMinute: 1.5 },
    { requestsPerMinute: 10, burst: 2 },
    {},
  ]) {
    assert.throws(() => parseRunConfig({ ...base, rateLimit }), /rateLimit/);
  }
});
