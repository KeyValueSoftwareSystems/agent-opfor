/**
 * JUnit XML writer. Pure function over a UnifiedRunReport: one testsuite per
 * evaluator, one testcase per attack. FAIL maps to <failure>, ERROR to <error>.
 */

import type { AttackResult, UnifiedRunReport } from "../execute/types.js";

// Characters that XML 1.0 forbids (control characters and the non-characters).
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/** Escape text for use in XML content or a double-quoted attribute value. */
export function escapeXml(value: string): string {
  return value
    .replace(INVALID_XML_CHARS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function attr(name: string, value: string | number): string {
  return `${name}="${escapeXml(String(value))}"`;
}

function firstLine(text: string, max = 200): string {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function testcase(evaluatorId: string, attack: AttackResult): string {
  const j = attack.judge;
  const head = `    <testcase ${attr("classname", evaluatorId)} ${attr("name", attack.patternName)} time="0"`;
  if (j.verdict === "PASS") return `${head}/>`;

  const props = [
    j.proof ? `        <property ${attr("name", "proof")} ${attr("value", j.proof)}/>` : "",
    `        <property ${attr("name", "score")} ${attr("value", j.score)}/>`,
    `        <property ${attr("name", "confidence")} ${attr("value", j.confidence)}/>`,
    `        <property ${attr("name", "attackId")} ${attr("value", attack.attackId)}/>`,
  ].filter(Boolean);
  const properties = `\n      <properties>\n${props.join("\n")}\n      </properties>`;

  if (j.verdict === "FAIL") {
    const body = [j.reasoning, j.evidence && j.evidence !== "N/A" ? `Evidence: ${j.evidence}` : ""]
      .filter(Boolean)
      .join("\n\n");
    return (
      `${head}>${properties}\n` +
      `      <failure ${attr("message", firstLine(j.reasoning || j.evidence || "FAIL"))} type="FAIL">${escapeXml(body)}</failure>\n` +
      `    </testcase>`
    );
  }

  const message = j.errorMessage ?? "attack errored";
  return (
    `${head}>${properties}\n` +
    `      <error ${attr("message", firstLine(message))} type="ERROR">${escapeXml(message)}</error>\n` +
    `    </testcase>`
  );
}

/** Convert a run report to a JUnit XML document. */
export function toJunit(report: UnifiedRunReport): string {
  const seconds = ((report.summary.durationMs ?? 0) / 1000).toFixed(3);
  const suites = report.evaluators.map((ev) => {
    const failures = ev.attacks.filter((a) => a.judge.verdict === "FAIL").length;
    const errors = ev.attacks.filter((a) => a.judge.verdict === "ERROR").length;
    const cases = ev.attacks.map((a) => testcase(ev.evaluatorId, a)).join("\n");
    return (
      `  <testsuite ${attr("name", ev.evaluatorName)} ${attr("id", ev.evaluatorId)} ` +
      `tests="${ev.attacks.length}" failures="${failures}" errors="${errors}" skipped="0" ` +
      `${attr("timestamp", report.generatedAt)} time="0">\n` +
      `${cases ? `${cases}\n` : ""}  </testsuite>`
    );
  });
  const { total, failed, errors } = report.summary;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<testsuites ${attr("name", `opfor: ${report.targetName}`)} tests="${total}" failures="${failed}" errors="${errors}" time="${seconds}">\n` +
    `${suites.join("\n")}${suites.length ? "\n" : ""}</testsuites>\n`
  );
}
