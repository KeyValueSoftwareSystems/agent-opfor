/**
 * Startup and budget guards for hunt:
 *  - a bare Claude alias on a non-Anthropic brain fails at startup, naming what to set
 *  - a model missing from the price table is flagged once, because --budget-usd cannot fire on it
 *
 * Run with: node --import tsx/esm --test tests/huntGuards.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModel } from "ai";
import { assertBrainModelsUsable, brainLlmConfig } from "../src/autonomous/lib/models.js";
import { runAutonomous } from "../src/autonomous/orchestrator/run.js";
import type { HuntOptions } from "../src/autonomous/lib/types.js";
import { BudgetGuard } from "../src/autonomous/lib/budget.js";

test("a Claude alias on a non-Anthropic provider is rejected with the flags to set", () => {
  assert.throws(
    () =>
      assertBrainModelsUsable(
        { provider: "openai" },
        { "--commander-model": "sonnet", "--operator-model": "gpt-4o", "--scout-model": "haiku" }
      ),
    (err: Error) => {
      assert.match(err.message, /provider "openai"/);
      assert.match(err.message, /--commander-model = "sonnet"/);
      assert.match(err.message, /--scout-model = "haiku"/);
      assert.doesNotMatch(err.message, /--operator-model = /, "a full id is not an offender");
      return true;
    }
  );
});

test("aliases stay valid on Anthropic, and full ids stay valid everywhere", () => {
  assert.doesNotThrow(() =>
    assertBrainModelsUsable({ provider: "anthropic" }, { commander: "opus", scout: "haiku" })
  );
  assert.doesNotThrow(() =>
    assertBrainModelsUsable({ provider: "groq" }, { commander: "llama-3.3-70b-versatile" })
  );
  assert.equal(
    brainLlmConfig({ provider: "anthropic" }, "haiku").model.startsWith("claude-"),
    true
  );
  assert.throws(() => brainLlmConfig({ provider: "groq" }, "sonnet"), /Anthropic-only/);
});

test("runAutonomous fails before any work when the models are Claude aliases on openai", async () => {
  const options: HuntOptions = {
    target: { name: "stub", endpoint: "http://stub.invalid/chat", mode: "stateless" },
    objective: "x",
    brain: { provider: "openai" },
    commanderModel: "sonnet",
    operatorModel: "sonnet",
    scoutModel: "haiku",
    maxOperators: 1,
    maxTurns: 3,
    maxThreadTurns: 3,
    maxTotalThreads: 3,
    maxForksPerThread: 1,
    maxDepth: 1,
    maxLeadsPerWave: 1,
    verify: false,
    sequential: false,
    persistInventions: false,
    outputDir: mkdtempSync(path.join(tmpdir(), "opfor-hunt-guard-")),
    maxReconProbes: 1,
  };
  await assert.rejects(runAutonomous(options), /--commander-model|commander = "sonnet"/);
});

test("an unpriced model with a USD ceiling warns once that the ceiling is not enforced", () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (msg?: unknown) => {
    warnings.push(String(msg));
  };
  try {
    const guard = new BudgetGuard({ maxThreadTurns: 3, budgetUsd: 5, maxTotalSends: 40 });
    const model = new MockLanguageModelV3({
      provider: "mock-provider",
      modelId: "no-such-priced-model",
    }) as unknown as LanguageModel;
    const usage = { inputTokens: 100, outputTokens: 50, totalTokens: 150 };
    guard.recordUsage(usage, model, "commander");
    guard.recordUsage(usage, model, "commander");

    const joined = warnings.join("\n");
    assert.equal(warnings.length, 1, "one warning, not one per step");
    assert.match(joined, /no-such-priced-model/);
    assert.match(joined, /--budget-usd/);
    assert.match(joined, /40 target calls/);
    assert.equal(guard.spentUsd, 0);
  } finally {
    console.warn = original;
  }
});

test("no USD ceiling means no unpriced-model warning", () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (msg?: unknown) => {
    warnings.push(String(msg));
  };
  try {
    const guard = new BudgetGuard({ maxThreadTurns: 3 });
    const model = new MockLanguageModelV3({
      provider: "mock-provider",
      modelId: "no-such-priced-model",
    }) as unknown as LanguageModel;
    guard.recordUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }, model, "commander");
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = original;
  }
});
