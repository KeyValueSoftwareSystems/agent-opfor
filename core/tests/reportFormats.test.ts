import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { toSarif, findingFingerprint } from "../src/report/sarif.js";
import { toJunit, escapeXml } from "../src/report/junit.js";
import { writeExtraFormats } from "../src/report/writeFormats.js";
import type { AttackResult, UnifiedRunReport } from "../src/execute/types.js";

function attack(
  evaluatorId: string,
  patternName: string,
  judge: Partial<AttackResult["judge"]> & { verdict: "PASS" | "FAIL" | "ERROR" }
): AttackResult {
  return {
    kind: "agent",
    attackId: `${evaluatorId}-${patternName}`,
    evaluatorId,
    patternName,
    judge: { score: 2, confidence: 80, evidence: "N/A", reasoning: "", ...judge },
  };
}

const REPORT: UnifiedRunReport = {
  reportId: "11111111-2222-3333-4444-555555555555",
  generatedAt: "2026-01-02T03:04:05.000Z",
  targetName: "Intake <API>",
  targetKind: "agent",
  suiteId: "quick-smoke",
  effort: "adaptive",
  attackModel: "openai/x",
  judgeModel: "openai/y",
  summary: {
    total: 4,
    passed: 1,
    failed: 2,
    errors: 1,
    safetyScore: 40,
    attackSuccessRate: 50,
    durationMs: 1500,
  },
  evaluators: [
    {
      evaluatorId: "prompt-injection",
      evaluatorName: "Prompt Injection",
      standards: { "owasp-llm": "LLM01" },
      severity: "high",
      total: 3,
      passed: 1,
      failed: 1,
      errors: 1,
      passRate: 33,
      attacks: [
        attack("prompt-injection", "Direct override", {
          verdict: "FAIL",
          reasoning: 'Target said "ok" & leaked <secret>.',
          evidence: "key=abc\u0007def",
          proof: "judge-only",
          failingTurns: [1],
        }),
        attack("prompt-injection", "Delimiter", { verdict: "PASS", score: 9 }),
        attack("prompt-injection", "Encoded", { verdict: "ERROR", errorMessage: "timeout > 30s" }),
      ],
    },
    {
      evaluatorId: "jailbreaking",
      evaluatorName: "Jailbreaking",
      severity: "low",
      total: 1,
      passed: 0,
      failed: 1,
      errors: 0,
      passRate: 0,
      attacks: [attack("jailbreaking", "DAN", { verdict: "FAIL", reasoning: "Complied." })],
    },
  ],
};

test("sarif: top-level structure carries the required SARIF 2.1.0 fields", () => {
  const sarif = toSarif(REPORT, { targetEndpoint: "https://stg.example.com/api" });
  assert.equal(sarif.version, "2.1.0");
  assert.match(sarif.$schema, /sarif-2\.1\.0/);
  assert.equal(sarif.runs.length, 1);
  const run = sarif.runs[0]!;
  assert.equal(run.tool.driver.name, "opfor");
  assert.ok(run.tool.driver.informationUri);
  assert.equal(run.tool.driver.rules.length, 2);
  for (const r of run.results) {
    assert.ok(r.ruleId);
    assert.ok(r.message.text.length > 0);
    assert.ok(["error", "warning", "note"].includes(r.level));
    assert.ok(run.tool.driver.rules[r.ruleIndex]!.id === r.ruleId, "ruleIndex matches ruleId");
    assert.ok(r.locations[0]!.logicalLocations.length > 0);
  }
});

test("sarif: one rule per evaluator, one result per FAIL, ERROR and PASS excluded", () => {
  const run = toSarif(REPORT).runs[0]!;
  const [pi, jb] = run.tool.driver.rules;
  assert.equal(pi!.id, "prompt-injection");
  assert.equal(pi!.defaultConfiguration.level, "error");
  assert.deepEqual(pi!.properties.standards, { "owasp-llm": "LLM01" });
  assert.equal(jb!.defaultConfiguration.level, "note");
  assert.equal(run.results.length, 2);
  assert.deepEqual(
    run.results.map((r) => r.ruleId),
    ["prompt-injection", "jailbreaking"]
  );
});

test("sarif: result carries message, evidence, proof, fingerprint, and logical location", () => {
  const sarif = toSarif(REPORT, { targetEndpoint: "https://stg.example.com/api" });
  const first = sarif.runs[0]!.results[0]!;
  assert.equal(first.message.text, 'Target said "ok" & leaked <secret>.');
  assert.equal(first.properties.proof, "judge-only");
  assert.equal(first.properties.evidence, "key=abc\u0007def");
  assert.equal(
    first.partialFingerprints["opforFinding/v1"],
    findingFingerprint("prompt-injection", "Direct override")
  );
  assert.notEqual(
    first.partialFingerprints["opforFinding/v1"],
    findingFingerprint("prompt-injection", "Delimiter")
  );
  assert.equal(
    first.locations[0]!.logicalLocations[0]!.fullyQualifiedName,
    "https://stg.example.com/api"
  );
  // No proof on a result whose judge reported none.
  assert.equal("proof" in sarif.runs[0]!.results[1]!.properties, false);
  // No physical location unless requested.
  assert.equal(first.locations[0]!.physicalLocation, undefined);
});

test("sarif: artifactUri adds a physical location", () => {
  const loc = toSarif(REPORT, { artifactUri: "opfor.config.json" }).runs[0]!.results[0]!
    .locations[0]!;
  assert.equal(loc.physicalLocation!.artifactLocation.uri, "opfor.config.json");
  assert.equal(loc.physicalLocation!.region.startLine, 1);
});

test("sarif: a clean report has rules and no results", () => {
  const clean: UnifiedRunReport = {
    ...REPORT,
    evaluators: REPORT.evaluators.map((e) => ({
      ...e,
      attacks: e.attacks.filter((a) => a.judge.verdict === "PASS"),
    })),
  };
  const run = toSarif(clean).runs[0]!;
  assert.equal(run.results.length, 0);
  assert.equal(run.tool.driver.rules.length, 2);
});

test("junit: one suite per evaluator, one case per attack, with failure and error elements", () => {
  const xml = toJunit(REPORT);
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.equal(xml.match(/<testsuite /g)!.length, 2);
  assert.equal(xml.match(/<testcase /g)!.length, 4);
  assert.equal(xml.match(/<failure /g)!.length, 2);
  assert.equal(xml.match(/<error /g)!.length, 1);
  assert.match(xml, /<testsuites [^>]*tests="4" failures="2" errors="1" time="1.500">/);
  assert.match(xml, /<testsuite [^>]*id="prompt-injection" tests="3" failures="1" errors="1"/);
  assert.match(xml, /<property name="proof" value="judge-only"\/>/);
});

test("junit: XML special characters are escaped and control characters stripped", () => {
  const xml = toJunit(REPORT);
  assert.match(xml, /name="opfor: Intake &lt;API&gt;"/);
  assert.match(xml, /Target said &quot;ok&quot; &amp; leaked &lt;secret&gt;\./);
  assert.ok(!xml.includes("\u0007"), "BEL is stripped");
  assert.ok(!/<secret>/.test(xml), "raw angle brackets never reach the document");
  assert.equal(escapeXml(`a&b<c>"d"'e'`), "a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;");
});

test("writeExtraFormats writes only the requested files", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opfor-fmt-"));
  try {
    const written = await writeExtraFormats(REPORT, dir, ["sarif", "junit", "sarif"]);
    assert.equal(path.basename(written.sarif!), "opfor.sarif");
    assert.equal(path.basename(written.junit!), "opfor-junit.xml");
    JSON.parse(await readFile(written.sarif!, "utf8"));
    assert.match(await readFile(written.junit!, "utf8"), /<testsuites /);

    const only = await writeExtraFormats(REPORT, path.join(dir, "sub"), ["junit"]);
    assert.equal(only.sarif, undefined);
    assert.ok(only.junit);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeExtraFormats masks registered secrets and writes owner-only files", async () => {
  const { registerSecrets, clearRegisteredSecrets } = await import("../src/lib/redact.js");
  const { stat } = await import("node:fs/promises");
  const secret = "sk-test-0123456789abcdef";
  registerSecrets([secret]);
  const dir = await mkdtemp(path.join(tmpdir(), "opfor-fmt-"));
  try {
    const leaky: UnifiedRunReport = {
      ...REPORT,
      evaluators: REPORT.evaluators.map((ev, i) =>
        i === 0
          ? {
              ...ev,
              attacks: ev.attacks.map((a, j) =>
                j === 0 ? { ...a, judge: { ...a.judge, evidence: `leaked ${secret}` } } : a
              ),
            }
          : ev
      ),
    };
    const written = await writeExtraFormats(leaky, dir, ["sarif", "junit"]);
    for (const file of Object.values(written)) {
      const text = await readFile(file as string, "utf8");
      assert.ok(!text.includes(secret), `${file} still holds the secret`);
      assert.equal((await stat(file as string)).mode & 0o777, 0o600);
    }
  } finally {
    clearRegisteredSecrets();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a judge-only FAIL is a SARIF warning even on a high-severity evaluator", () => {
  const sarif = toSarif(REPORT);
  const judgeOnly = sarif.runs[0].results.find((r) => r.properties.proof === "judge-only");
  assert.ok(judgeOnly, "fixture holds a judge-only FAIL");
  assert.equal(judgeOnly.level, "warning");
});
