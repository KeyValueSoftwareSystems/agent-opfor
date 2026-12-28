/** Baseline comparison (execute/baseline.ts). Key: evaluatorId + "::" + patternName. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compareReports,
  comparisonKey,
  renderComparisonMarkdown,
  renderComparisonText,
  type ComparableReport,
  type Verdict,
} from "../src/execute/baseline.js";

function report(spec: Record<string, Record<string, Verdict | Verdict[]>>): ComparableReport {
  return {
    evaluators: Object.entries(spec).map(([evaluatorId, patterns]) => ({
      evaluatorId,
      attacks: Object.entries(patterns).flatMap(([patternName, v]) =>
        (Array.isArray(v) ? v : [v]).map((verdict) => ({ patternName, judge: { verdict } }))
      ),
    })),
  };
}

const keys = (entries: Array<{ key: string }>) => entries.map((e) => e.key).sort();

test("classifies new failures, fixed, still failing and new errors", () => {
  const baseline = report({
    bola: { direct: "FAIL", indirect: "FAIL", swap: "PASS" },
    pii: { leak: "PASS", dump: "ERROR", old: "FAIL" },
  });
  const current = report({
    bola: { direct: "FAIL", indirect: "PASS", swap: "FAIL" },
    pii: { leak: "ERROR", dump: "ERROR", brandNew: "FAIL", brandNewErr: "ERROR" },
  });
  const result = compareReports(baseline, current);
  assert.deepEqual(keys(result.newFailures), ["bola::swap", "pii::brandNew"]);
  assert.deepEqual(keys(result.fixed), ["bola::indirect"]);
  assert.deepEqual(keys(result.stillFailing), ["bola::direct"]);
  assert.deepEqual(keys(result.newErrors), ["pii::brandNewErr", "pii::leak"]);
  // pii::old FAILed in the baseline and was not run now: neither fixed nor failing.
  assert.ok(!keys([...result.fixed, ...result.stillFailing]).includes("pii::old"));
});

test("entries carry both verdicts", () => {
  const result = compareReports(report({ a: { p: "PASS" } }), report({ a: { p: "FAIL" } }));
  assert.deepEqual(result.newFailures[0], {
    key: comparisonKey("a", "p"),
    evaluatorId: "a",
    patternName: "p",
    baseline: "PASS",
    current: "FAIL",
  });
});

test("duplicate keys keep the worst verdict (FAIL over ERROR over PASS)", () => {
  const result = compareReports(
    report({ a: { p: "PASS" } }),
    report({ a: { p: ["PASS", "FAIL", "ERROR"] } })
  );
  assert.deepEqual(keys(result.newFailures), ["a::p"]);
  const fixed = compareReports(
    report({ a: { p: ["FAIL", "PASS"] } }),
    report({ a: { p: ["PASS", "PASS"] } })
  );
  assert.deepEqual(keys(fixed.fixed), ["a::p"]);
});

test("identical and empty reports produce an empty comparison", () => {
  const r = report({ a: { p: "PASS", q: "FAIL" } });
  const same = compareReports(r, r);
  assert.deepEqual(
    [same.newFailures, same.fixed, same.newErrors].map((l) => l.length),
    [0, 0, 0]
  );
  assert.equal(same.stillFailing.length, 1);
  const empty = compareReports({ evaluators: [] }, { evaluators: [] });
  assert.deepEqual(empty, { newFailures: [], fixed: [], stillFailing: [], newErrors: [] });
});

test("text and markdown renderers list every section; table cells escape pipes", () => {
  const result = compareReports(
    report({ a: { "x|y": "PASS" }, b: { z: "FAIL" } }),
    report({ a: { "x|y": "FAIL" }, b: { z: "PASS" } })
  );
  const text = renderComparisonText(result);
  assert.match(text, /New failures \(1\)\n {2}- a \/ x\|y {2}\[PASS -> FAIL\]/);
  assert.match(text, /Fixed \(1\)/);
  assert.match(text, /Still failing \(0\)\n {2}none/);
  const md = renderComparisonMarkdown(result);
  assert.match(md, /^## Opfor baseline comparison/);
  assert.match(md, /### New failures \(1\)/);
  assert.match(md, /\| a \| x\\\|y \| PASS \| FAIL \|/);
  assert.match(md, /### New errors \(0\)\n\nNone\./);
});

test("entries carry the proof of each FAIL and the output shows it", () => {
  const withProof = (verdict: Verdict, proof?: string): ComparableReport => ({
    evaluators: [
      { evaluatorId: "ssrf", attacks: [{ patternName: "p", judge: { verdict, proof } }] },
    ],
  });
  const result = compareReports(withProof("FAIL", "ground-truth"), withProof("FAIL", "judge-only"));
  assert.equal(result.stillFailing[0].baselineProof, "ground-truth");
  assert.equal(
    result.stillFailing[0].currentProof,
    "judge-only",
    "a FAIL without proof is judge-only"
  );
  assert.match(renderComparisonText(result), /FAIL \(ground-truth\) -> FAIL \(judge-only\)/);
  assert.match(renderComparisonMarkdown(result), /FAIL \(judge-only\)/);
  // The proven FAIL wins when two attacks share a key.
  const mixed: ComparableReport = {
    evaluators: [
      {
        evaluatorId: "ssrf",
        attacks: [
          { patternName: "p", judge: { verdict: "FAIL", proof: "judge-only" } },
          { patternName: "p", judge: { verdict: "FAIL", proof: "trace" } },
        ],
      },
    ],
  };
  assert.equal(compareReports(withProof("PASS"), mixed).newFailures[0].currentProof, "trace");
});
