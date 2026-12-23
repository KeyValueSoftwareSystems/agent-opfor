import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeReport } from "../src/report/buildReport.js";
import { clearRegisteredSecrets, registerSecrets } from "../src/lib/redact.js";
import type { UnifiedRunReport } from "../src/execute/types.js";

const fakeKey = ["sk", "-", "Q".repeat(24)].join("");
const envSecret = "env-held-credential-value";

function report(): UnifiedRunReport {
  return {
    reportId: "11111111-2222-3333-4444-555555555555",
    generatedAt: "2026-01-01T00:00:00.000Z",
    targetName: "Persist Target",
    targetKind: "agent",
    suiteId: "Custom",
    effort: "adaptive",
    attackModel: "a",
    judgeModel: "b",
    summary: { total: 1, passed: 0, failed: 1, errors: 0, safetyScore: 0, attackSuccessRate: 100 },
    evaluators: [
      {
        evaluatorId: "ev",
        evaluatorName: "Ev",
        severity: "high",
        total: 1,
        passed: 0,
        failed: 1,
        errors: 0,
        passRate: 0,
        attacks: [
          {
            kind: "agent",
            attackId: "a1",
            patternName: "p",
            prompt: `please use ${fakeKey}`,
            response: `Authorization: Bearer ${"t".repeat(30)} and ${envSecret}`,
            judge: { verdict: "FAIL", score: 0, confidence: 1, evidence: fakeKey, reasoning: "r" },
          },
        ],
      },
    ],
  } as unknown as UnifiedRunReport;
}

test("written JSON and HTML are redacted; the in-memory report is not", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opfor-persist-"));
  try {
    registerSecrets([envSecret]);
    const r = report();
    const { html, json } = await writeReport(r, dir);
    for (const file of [html, json]) {
      const text = await readFile(file, "utf8");
      assert.ok(!text.includes(fakeKey), `${path.basename(file)} leaks the key`);
      assert.ok(!text.includes(envSecret), `${path.basename(file)} leaks the env secret`);
      assert.ok(!text.includes("t".repeat(30)), `${path.basename(file)} leaks the bearer token`);
      assert.ok(text.includes("[REDACTED]"));
    }
    JSON.parse(await readFile(json, "utf8"));
    assert.ok(JSON.stringify(r).includes(fakeKey));
  } finally {
    clearRegisteredSecrets();
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  "report folder is 0700 and files are 0600",
  { skip: process.platform === "win32" },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "opfor-persist-"));
    try {
      const { json } = await writeReport(report(), dir);
      const folder = path.dirname(json);
      assert.equal((await stat(folder)).mode & 0o777, 0o700);
      for (const f of await readdir(folder)) {
        assert.equal((await stat(path.join(folder, f))).mode & 0o777, 0o600, f);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);
