// Process exit codes for the `opfor` CLI. A CI pipeline reads these, so each
// outcome maps to exactly one code. Documented in docs/cli.md ("Exit codes").
import { CommanderError } from "commander";

export const EXIT_OK = 0; // ran fully, no FAIL verdicts
export const EXIT_FINDINGS = 1; // ran fully, one or more FAIL verdicts
export const EXIT_INCOMPLETE = 2; // partial run, zero attacks, aborted prompt, target stop, crash
export const EXIT_USAGE = 3; // bad flags, unreadable or invalid config, unknown suite

/**
 * Exit code for a finished run. Incomplete outcomes win over findings: a
 * partial run cannot show that no finding exists, so it never returns 0.
 */
export function exitCodeForReport(report: {
  stopReason?: string;
  summary: { total: number; passed: number; failed: number };
}): number {
  const { summary, stopReason } = report;
  if (stopReason || summary.total === 0) return EXIT_INCOMPLETE;
  if (summary.passed === 0 && summary.failed === 0) return EXIT_INCOMPLETE; // every attack errored
  return summary.failed > 0 ? EXIT_FINDINGS : EXIT_OK;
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
