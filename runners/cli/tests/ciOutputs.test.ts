import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appendCiOutputs, formatCiOutputs, type CiOutputs } from "../src/lib/ciOutputs.js";

const base: CiOutputs = {
  exitCode: 1,
  findings: 2,
  failed: 3,
  passed: 10,
  errors: 1,
  safetyScore: 72.5,
  reportJson: "/r/run/x-report.json",
  reportHtml: "/r/run/x-report.html",
};

test("formatCiOutputs writes one key=value line per output", () => {
  assert.equal(
    formatCiOutputs(base),
    [
      "exit_code=1",
      "findings=2",
      "failed=3",
      "passed=10",
      "errors=1",
      "safety_score=72.5",
      "report_json=/r/run/x-report.json",
      "report_html=/r/run/x-report.html",
      "",
    ].join("\n")
  );
});

test("null safety score is an empty value and newlines are flattened", () => {
  const out = formatCiOutputs({ ...base, safetyScore: null, reportJson: "a\nb=c" });
  assert.match(out, /^safety_score=$/m);
  assert.match(out, /^report_json=a b=c$/m);
});

test("appendCiOutputs creates the file, then appends", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opfor-outputs-"));
  const file = path.join(dir, "sub", "out.txt");
  await appendCiOutputs(file, base);
  await appendCiOutputs(file, { ...base, exitCode: 0 });
  const text = await readFile(file, "utf8");
  assert.equal(text.match(/^exit_code=/gm)?.length, 2);
  assert.ok(text.indexOf("exit_code=1") < text.indexOf("exit_code=0"));

  const existing = path.join(dir, "existing.txt");
  await writeFile(existing, "prior=1\n");
  await appendCiOutputs(existing, base);
  assert.ok((await readFile(existing, "utf8")).startsWith("prior=1\nexit_code=1\n"));
});
