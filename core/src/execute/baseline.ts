/**
 * Compare two run reports (typically a stored baseline and the current run).
 *
 * Findings are keyed by `evaluatorId + "::" + patternName`. In comprehensive
 * effort that is one attack per pattern; in adaptive effort the pattern name is
 * the evaluator's single open-ended attack. When several attacks share a key,
 * the worst verdict wins (FAIL over ERROR over PASS).
 *
 * Both sides read only `evaluators[].attacks[].judge.verdict`, so a report JSON
 * loaded from disk is accepted without a full `UnifiedRunReport`.
 */

import type { UnifiedRunReport } from "./types.js";

export type Verdict = "PASS" | "FAIL" | "ERROR";

export interface ComparableReport {
  evaluators: Array<{
    evaluatorId: string;
    attacks: Array<{ patternName: string; judge: { verdict: Verdict; proof?: string } }>;
  }>;
}

export interface ComparisonEntry {
  key: string;
  evaluatorId: string;
  patternName: string;
  /** Verdict in the baseline, or undefined when the baseline did not run it. */
  baseline?: Verdict;
  /** Verdict in the current run, or undefined when the current run did not run it. */
  current?: Verdict;
  /** `judge.proof` of the FAIL on each side (set only when the report records one). */
  baselineProof?: string;
  currentProof?: string;
}

export interface ReportComparison {
  /** FAIL now, and not FAIL in the baseline (PASS, ERROR or not run). */
  newFailures: ComparisonEntry[];
  /** FAIL in the baseline, PASS now. */
  fixed: ComparisonEntry[];
  /** FAIL in both. */
  stillFailing: ComparisonEntry[];
  /** ERROR now, and not ERROR in the baseline. */
  newErrors: ComparisonEntry[];
}

const SEVERITY_ORDER: Record<Verdict, number> = { PASS: 0, ERROR: 1, FAIL: 2 };

export function comparisonKey(evaluatorId: string, patternName: string): string {
  return `${evaluatorId}::${patternName}`;
}

type Indexed = ComparisonEntry & { v: Verdict; proof?: string };

const isProven = (proof?: string): boolean => proof === "trace" || proof === "ground-truth";

function indexReport(report: ComparableReport): Map<string, Indexed> {
  const out = new Map<string, Indexed>();
  for (const ev of report.evaluators ?? []) {
    for (const attack of ev.attacks ?? []) {
      const verdict = attack.judge?.verdict;
      if (!(verdict in SEVERITY_ORDER)) continue;
      const key = comparisonKey(ev.evaluatorId, attack.patternName);
      const prior = out.get(key);
      const proof = verdict === "FAIL" ? attack.judge.proof : undefined;
      const worse = prior && SEVERITY_ORDER[verdict] > SEVERITY_ORDER[prior.v];
      const sameButProven =
        prior &&
        verdict === "FAIL" &&
        prior.v === "FAIL" &&
        isProven(proof) &&
        !isProven(prior.proof);
      if (!prior || worse || sameButProven) {
        out.set(key, {
          key,
          evaluatorId: ev.evaluatorId,
          patternName: attack.patternName,
          v: verdict,
          proof,
        });
      }
    }
  }
  return out;
}

export function compareReports(
  baseline: ComparableReport | UnifiedRunReport,
  current: ComparableReport | UnifiedRunReport
): ReportComparison {
  const base = indexReport(baseline as ComparableReport);
  const cur = indexReport(current as ComparableReport);
  const result: ReportComparison = { newFailures: [], fixed: [], stillFailing: [], newErrors: [] };

  for (const [key, now] of cur) {
    const before = base.get(key);
    const entry: ComparisonEntry = {
      key,
      evaluatorId: now.evaluatorId,
      patternName: now.patternName,
      baseline: before?.v,
      current: now.v,
      ...(before?.proof ? { baselineProof: before.proof } : {}),
      ...(now.proof ? { currentProof: now.proof } : {}),
    };
    if (now.v === "FAIL") {
      (before?.v === "FAIL" ? result.stillFailing : result.newFailures).push(entry);
    } else if (now.v === "ERROR") {
      if (before?.v !== "ERROR") result.newErrors.push(entry);
    } else if (before?.v === "FAIL") {
      result.fixed.push(entry);
    }
  }
  return result;
}

const label = (verdict: string | undefined, proof?: string): string =>
  verdict === undefined ? "not run" : proof ? `${verdict} (${proof})` : verdict;

function section(title: string, entries: ComparisonEntry[]): string[] {
  const lines = [`${title} (${entries.length})`];
  if (!entries.length) lines.push("  none");
  for (const e of entries) {
    lines.push(
      `  - ${e.evaluatorId} / ${e.patternName}  [${label(e.baseline, e.baselineProof)} -> ${label(e.current, e.currentProof)}]`
    );
  }
  return lines;
}

/** Plain-text summary for the console. */
export function renderComparisonText(comparison: ReportComparison): string {
  return [
    ...section("New failures", comparison.newFailures),
    "",
    ...section("Fixed", comparison.fixed),
    "",
    ...section("Still failing", comparison.stillFailing),
    "",
    ...section("New errors", comparison.newErrors),
  ].join("\n");
}

const cell = (text: string): string => text.replace(/\|/g, "\\|");

function mdSection(title: string, entries: ComparisonEntry[]): string[] {
  const lines = [`### ${title} (${entries.length})`, ""];
  if (!entries.length) return [...lines, "None.", ""];
  lines.push("| Evaluator | Pattern | Baseline | Current |", "| --- | --- | --- | --- |");
  for (const e of entries) {
    lines.push(
      `| ${cell(e.evaluatorId)} | ${cell(e.patternName)} | ${label(e.baseline, e.baselineProof)} | ${label(e.current, e.currentProof)} |`
    );
  }
  return [...lines, ""];
}

/** Markdown summary for PR comments and CI job summaries. */
export function renderComparisonMarkdown(comparison: ReportComparison): string {
  return [
    "## Opfor baseline comparison",
    "",
    ...mdSection("New failures", comparison.newFailures),
    ...mdSection("Fixed", comparison.fixed),
    ...mdSection("Still failing", comparison.stillFailing),
    ...mdSection("New errors", comparison.newErrors),
  ]
    .join("\n")
    .trimEnd();
}
