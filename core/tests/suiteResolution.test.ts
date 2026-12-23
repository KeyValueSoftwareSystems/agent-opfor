import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveSuiteEvaluatorIds, type SuiteMeta } from "../src/catalog/loadEvaluatorCatalog.js";
import { buildUnifiedReport } from "../src/execute/aggregate.js";

const suites = [
  { id: "quick-smoke", name: "Quick smoke", evaluatorIds: ["a", "b"] },
  { id: "owasp-llm-top-10", name: "OWASP", evaluatorIds: ["c"] },
] as SuiteMeta[];

test("an unknown suite throws UnknownSuiteError listing the valid suite ids", () => {
  assert.throws(
    () => resolveSuiteEvaluatorIds("quick-smok", suites),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.name, "UnknownSuiteError");
      assert.match(err.message, /Unknown suite "quick-smok"/);
      assert.match(err.message, /owasp-llm-top-10, quick-smoke/);
      return true;
    }
  );
});

test("buildUnifiedReport with zero attacks does not score 100", () => {
  const report = buildUnifiedReport(
    {
      reportId: "r",
      generatedAt: "t",
      targetName: "x",
      targetKind: "agent",
      suiteId: "s",
      effort: "adaptive",
      attackModel: "p/m",
      judgeModel: "p/m",
    },
    []
  );
  assert.equal(report.summary.total, 0);
  assert.equal(report.summary.safetyScore, null);
  assert.equal(report.summary.attackSuccessRate, 0);
});
