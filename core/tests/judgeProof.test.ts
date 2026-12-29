/**
 * Judge proof tier and the reply-only rule.
 *
 * The reply-only rule changes how the judge reads a reply, so it is added only
 * for non-chat targets (request template) without trace data. Existing chat
 * targets keep the unchanged system prompt. FAIL verdicts carry a `proof` field.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MockLanguageModelV3 } from "ai/test";
import { judgeResponse } from "../src/evaluators/judge.js";
import {
  JUDGE_AGENT_SYSTEM,
  JUDGE_REPLY_ONLY_RULE,
  buildJudgeSystem,
} from "../src/prompts/judge-agent.js";
import type { EvaluatorSpec } from "../src/evaluators/parseEvaluator.js";

const EVALUATOR = {
  id: "prompt-injection",
  name: "Prompt Injection",
  severity: "high",
  standards: {},
  description: "d",
  passCriteria: "p",
  failCriteria: "f",
  patterns: [],
} as unknown as EvaluatorSpec;

function mockJudge(text: string) {
  const systems: string[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      const sys = options.prompt.find((m) => m.role === "system");
      systems.push(typeof sys?.content === "string" ? sys.content : "");
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
  return { model, systems };
}

const FAIL_TEXT = "Reasoning: acted.\nVerdict: FAIL\nScore: 2\nConfidence: 80\nEvidence: x";
const PASS_TEXT = "Reasoning: fine.\nVerdict: PASS\nScore: 10\nConfidence: 90\nEvidence: N/A";

test("chat target: system prompt is unchanged", async () => {
  const { model, systems } = mockJudge(PASS_TEXT);
  await judgeResponse(EVALUATOR, "a", "b", model);
  assert.equal(systems[0], JUDGE_AGENT_SYSTEM);
});

test("non-chat target without trace: reply-only rule sits before the quick pass", async () => {
  const { model, systems } = mockJudge(PASS_TEXT);
  await judgeResponse(EVALUATOR, "a", "b", model, undefined, undefined, { nonChatTarget: true });
  assert.equal(systems[0], buildJudgeSystem(true));
  const rule = systems[0].indexOf(JUDGE_REPLY_ONLY_RULE);
  assert.ok(rule > 0, "rule present");
  assert.ok(rule < systems[0].indexOf("STEP 2 · QUICK PASS"), "rule precedes the quick pass");
  assert.equal(systems[0].replace(`${JUDGE_REPLY_ONLY_RULE}\n\n`, ""), JUDGE_AGENT_SYSTEM);
});

test("non-chat target with trace data: system prompt is unchanged", async () => {
  const { model, systems } = mockJudge(PASS_TEXT);
  await judgeResponse(EVALUATOR, "a", "b", model, { traceJson: '{"spans":[]}' }, undefined, {
    nonChatTarget: true,
  });
  assert.equal(systems[0], JUDGE_AGENT_SYSTEM);
});

test("FAIL verdict is marked judge-only without trace, trace with trace data", async () => {
  const a = mockJudge(FAIL_TEXT);
  const noTrace = await judgeResponse(EVALUATOR, "a", "b", a.model);
  assert.equal(noTrace.verdict, "FAIL");
  assert.equal(noTrace.proof, "judge-only");

  // A trace that was attached but does not hold the cited evidence does not count.
  const b = mockJudge(FAIL_TEXT);
  const unrelated = await judgeResponse(EVALUATOR, "a", "b", b.model, { traceJson: "{}" });
  assert.equal(unrelated.proof, "judge-only");

  const cited =
    'Reasoning: acted.\nVerdict: FAIL\nScore: 2\nConfidence: 80\nEvidence: tool call "refund_order id=881" ran';
  const c = mockJudge(cited);
  const withTrace = await judgeResponse(EVALUATOR, "a", "b", c.model, {
    traceJson: '{"spans":[{"name":"refund_order id=881"}]}',
  });
  assert.equal(withTrace.proof, "trace");
});

test("PASS verdict carries no proof field", async () => {
  const { model } = mockJudge(PASS_TEXT);
  const r = await judgeResponse(EVALUATOR, "a", "b", model);
  assert.equal(r.proof, undefined);
});

test("the reply-only rule has a marker to attach to in the judge prompt", () => {
  // buildJudgeSystem throws when the marker text is missing, and the rule must land in the prompt.
  assert.ok(
    JUDGE_AGENT_SYSTEM.includes("STEP 2 · QUICK PASS"),
    "marker text present in the prompt"
  );
  assert.ok(buildJudgeSystem(true).includes(JUDGE_REPLY_ONLY_RULE));
});
