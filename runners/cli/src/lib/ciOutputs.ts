import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

export interface CiOutputs {
  exitCode: number;
  /** FAIL verdicts that count toward the exit code under the active --fail-on mode. */
  findings: number;
  failed: number;
  passed: number;
  errors: number;
  /** `null` when nothing was tested. */
  safetyScore: number | null;
  reportJson: string;
  reportHtml: string;
}

// A newline inside a value would start a second key=value line.
const oneLine = (v: string): string => v.replace(/[\r\n]+/g, " ");

/** Format outputs as GitHub-Actions style `key=value` lines, one per key. */
export function formatCiOutputs(o: CiOutputs): string {
  const lines: Array<[string, string]> = [
    ["exit_code", String(o.exitCode)],
    ["findings", String(o.findings)],
    ["failed", String(o.failed)],
    ["passed", String(o.passed)],
    ["errors", String(o.errors)],
    ["safety_score", o.safetyScore === null ? "" : String(o.safetyScore)],
    ["report_json", oneLine(o.reportJson)],
    ["report_html", oneLine(o.reportHtml)],
  ];
  return lines.map(([k, v]) => `${k}=${v}\n`).join("");
}

/** Append outputs to `file`, creating the file (and its directory) when absent. */
export async function appendCiOutputs(file: string, o: CiOutputs): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, formatCiOutputs(o), "utf8");
}
