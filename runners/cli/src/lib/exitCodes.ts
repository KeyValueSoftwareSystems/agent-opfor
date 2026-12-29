// Process exit codes for the `opfor` CLI. A CI pipeline reads these, so each
// outcome maps to exactly one code. Documented in docs/cli.md ("Exit codes").
import { CommanderError } from "commander";

export const EXIT_OK = 0; // ran fully, no FAIL verdicts
export const EXIT_FINDINGS = 1; // ran fully, one or more FAIL verdicts
export const EXIT_INCOMPLETE = 2; // partial run, zero attacks, aborted prompt, target stop, crash
export const EXIT_USAGE = 3; // bad flags, unreadable or invalid config, unknown suite

/** Which FAIL verdicts turn into exit code 1. */
export const FAIL_ON_MODES = ["any", "proven", "new", "none"] as const;
export type FailOn = (typeof FAIL_ON_MODES)[number];

/** Proof values that back a FAIL beyond the judge's reading of the reply text. */
const PROVEN = new Set(["trace", "ground-truth"]);

/** Validate a `--fail-on` value. Returns undefined for an unknown mode. */
export function parseFailOn(value: string): FailOn | undefined {
  const v = value.trim().toLowerCase();
  return (FAIL_ON_MODES as readonly string[]).includes(v) ? (v as FailOn) : undefined;
}

interface ExitReport {
  stopReason?: string;
  summary: { total: number; passed: number; failed: number; errors?: number };
  /** A failed oracle control step means "no leak seen" proves nothing. */
  oracleSummary?: { controlFailed?: boolean };
  /** Needed for `failOn: "proven"`; without it no FAIL counts as proven. */
  evaluators?: Array<{
    evaluatorId?: string;
    attacks: Array<{ patternName?: string; judge: { verdict: string; proof?: string } }>;
  }>;
}

/**
 * Under `proven` and `new`, a run where more than this share of attacks errored is incomplete: a
 * clean exit would then rest on a few attacks that happened to run.
 */
export const MAX_ERROR_SHARE = 0.5;

/**
 * Usage error text when `--fail-on proven` is requested but nothing in the config can produce a
 * proof (no oracle, no telemetry), or undefined when a proof is possible. Without this, the gate
 * exits 0 on a run that could never have proven anything.
 */
export function provenGateError(
  failOn: FailOn,
  config: { oracle?: unknown; telemetry?: { provider?: string } }
): string | undefined {
  if (failOn !== "proven") return undefined;
  const hasTelemetry = Boolean(config.telemetry?.provider && config.telemetry.provider !== "none");
  if (config.oracle || hasTelemetry) return undefined;
  return (
    "--fail-on proven needs a source of proof: add an `oracle` block (docs/oracle.md) or " +
    "a `telemetry` provider to the config. Without either, no FAIL can be proven and the gate would always pass."
  );
}

/** Options for deciding which FAIL verdicts count. */
export interface CountOptions {
  /** For `failOn: "new"`: keys (evaluatorId::patternName) of FAILs that are new against a baseline. */
  newFailureKeys?: ReadonlySet<string>;
}

/**
 * Number of FAIL verdicts that count toward exit code 1 under `failOn`:
 * every FAIL (`any`), only trace- or ground-truth-backed FAILs (`proven`),
 * or none.
 */
export function countedFindings(
  report: ExitReport,
  failOn: FailOn = "any",
  opts: CountOptions = {}
): number {
  if (failOn === "none") return 0;
  if (failOn === "any") return report.summary.failed;
  let n = 0;
  for (const ev of report.evaluators ?? []) {
    for (const a of ev.attacks) {
      if (a.judge.verdict !== "FAIL") continue;
      if (failOn === "new") {
        if (opts.newFailureKeys?.has(`${ev.evaluatorId}::${a.patternName}`)) n++;
      } else if (a.judge.proof !== undefined && PROVEN.has(a.judge.proof)) {
        n++;
      }
    }
  }
  return n;
}

/**
 * Exit code for a finished run. Incomplete outcomes win over findings: a
 * partial run cannot show that no finding exists, so it never returns 0.
 * `failOn` (default "any") selects which FAIL verdicts count as findings.
 */
export function exitCodeForReport(
  report: ExitReport,
  opts: { failOn?: FailOn } & CountOptions = {}
): number {
  const { summary, stopReason } = report;
  if (stopReason || summary.total === 0) return EXIT_INCOMPLETE;
  if (summary.passed === 0 && summary.failed === 0) return EXIT_INCOMPLETE; // every attack errored
  const failOn = opts.failOn ?? "any";
  if (failOn === "proven" || failOn === "new") {
    if (report.oracleSummary?.controlFailed) return EXIT_INCOMPLETE;
    const errors = summary.errors ?? 0;
    if (errors / summary.total > MAX_ERROR_SHARE) return EXIT_INCOMPLETE;
  }
  return countedFindings(report, failOn, opts) > 0 ? EXIT_FINDINGS : EXIT_OK;
}

/**
 * Exit code for an error thrown out of a command: commander parse errors and
 * an unknown suite (matched by name) are usage errors; help and version carry
 * exitCode 0 and stay 0; anything else, including a cancelled wizard prompt
 * and crashes, is an incomplete run.
 */
export function exitCodeForError(err: unknown): number {
  if (err instanceof CommanderError) return err.exitCode === 0 ? EXIT_OK : EXIT_USAGE;
  if (err instanceof Error && err.name === "UnknownSuiteError") return EXIT_USAGE;
  return EXIT_INCOMPLETE;
}
