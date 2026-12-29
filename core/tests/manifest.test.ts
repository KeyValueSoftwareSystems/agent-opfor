import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  canonicalJson,
  hashRunConfig,
  hashEvaluatorSource,
  redactConfigForHash,
  sha256Hex,
  stripUrlSecrets,
  buildRunManifest,
} from "../src/lib/manifest.js";
import type { RunConfig } from "../src/execute/types.js";
import type { EvaluatorSpec } from "../src/evaluators/parseEvaluator.js";

const fakeKey = ["sk", "-", "Q".repeat(24)].join("");

function config(overrides: Record<string, unknown> = {}): RunConfig {
  return {
    target: {
      kind: "agent",
      name: "t",
      description: "d",
      type: "http-endpoint",
      endpoint: "https://user:pw@example.com/chat?token=abc",
      apiKeyEnv: "TARGET_KEY",
      headers: { Authorization: `Bearer ${fakeKey}` },
    },
    selection: { mode: "evaluators", evaluators: ["x"] },
    attackerLlm: {
      provider: "openai",
      model: "gpt-4o-mini",
      baseURL: "https://u:p@llm.example.com/v1?k=1",
    },
    effort: "adaptive",
    turnMode: "single",
    turns: 1,
    ...overrides,
  } as unknown as RunConfig;
}

test("canonicalJson ignores key order and undefined", () => {
  assert.equal(
    canonicalJson({ b: 1, a: [{ d: 1, c: undefined }] }),
    canonicalJson({ a: [{ c: undefined, d: 1 }], b: 1 })
  );
});

test("config hash is stable and ignores secret values", () => {
  const a = hashRunConfig(config());
  assert.equal(a, hashRunConfig(config()));
  const b = hashRunConfig(
    config({
      target: {
        kind: "agent",
        name: "t",
        description: "d",
        type: "http-endpoint",
        endpoint: "https://other:other@example.com/chat?token=zzz",
        apiKeyEnv: "TARGET_KEY",
        headers: { Authorization: "Bearer something-else" },
      },
    })
  );
  assert.equal(a, b);
  assert.notEqual(a, hashRunConfig(config({ turns: 5 })));
});

test("redacted config holds no secret material", () => {
  const text = JSON.stringify(redactConfigForHash(config()));
  assert.ok(!text.includes(fakeKey));
  assert.ok(!text.includes("user:pw"));
  assert.ok(!text.includes("token=abc"));
  assert.ok(!text.includes("u:p@"));
  assert.ok(text.includes("TARGET_KEY"), "apiKeyEnv is a name and stays");
});

test("stripUrlSecrets drops userinfo and query", () => {
  assert.equal(stripUrlSecrets("https://a:b@h.example/p?q=1#f"), "https://h.example/p");
  assert.equal(stripUrlSecrets("not a url"), "not a url");
});

test("evaluator source hash: lone file equals sha256 of bytes, patterns change it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opfor-manifest-"));
  try {
    const file = path.join(dir, "evaluator.yaml");
    await writeFile(file, "id: x\n");
    assert.equal(await hashEvaluatorSource(file, true), sha256Hex("id: x\n"));
    await mkdir(path.join(dir, "patterns"));
    await writeFile(path.join(dir, "patterns", "a.yaml"), "name: a\n");
    const withPattern = await hashEvaluatorSource(file, true);
    assert.notEqual(withPattern, sha256Hex("id: x\n"));
    await writeFile(path.join(dir, "patterns", "a.yaml"), "name: b\n");
    assert.notEqual(await hashEvaluatorSource(file, true), withPattern);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildRunManifest records versions, models and evaluator hashes without secrets", async () => {
  const spec = {
    id: "custom-ev",
    name: "n",
    severity: "low",
    description: "",
    passCriteria: "p",
    failCriteria: "f",
    patterns: [],
  } as EvaluatorSpec;
  const cfg = config({ selection: { mode: "preloaded", evaluators: [spec] } });
  const m = await buildRunManifest({
    config: cfg,
    evaluators: [spec],
    startedAt: 0,
    finishedAt: 1000,
  });
  assert.equal(m.nodeVersion, process.version);
  assert.equal(m.startedAt, "1970-01-01T00:00:00.000Z");
  assert.match(m.opforVersion, /^\d+\.\d+\.\d+/);
  assert.match(m.configSha256, /^[0-9a-f]{64}$/);
  assert.equal(m.models.judge.model, "gpt-4o-mini");
  assert.equal(m.models.attacker.baseUrl, "https://llm.example.com/v1");
  assert.equal(m.evaluators[0].id, "custom-ev");
  assert.match(m.evaluators[0].sha256, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(m).includes(fakeKey));
});
