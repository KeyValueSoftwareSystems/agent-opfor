import path from "node:path";
import type { UnifiedRunReport } from "../execute/types.js";
import { redactDeep, knownSecrets } from "../lib/redact.js";
import { mkdirPrivate, writePrivateFile } from "../lib/secureFs.js";
import { toJunit } from "./junit.js";
import { toSarif, type SarifOptions } from "./sarif.js";

export type ExtraReportFormat = "sarif" | "junit";

export const EXTRA_REPORT_FORMATS: readonly ExtraReportFormat[] = ["sarif", "junit"];

/** File names written into the report directory. */
export const SARIF_FILE_NAME = "opfor.sarif";
export const JUNIT_FILE_NAME = "opfor-junit.xml";

/**
 * Write the requested extra report formats into `dir` and return the path of
 * each file written. The HTML + JSON reports come from `writeReport`; this
 * function adds machine-readable formats next to them.
 */
export async function writeExtraFormats(
  report: UnifiedRunReport,
  dir: string,
  formats: ExtraReportFormat[],
  sarifOptions: SarifOptions = {}
): Promise<Partial<Record<ExtraReportFormat, string>>> {
  await mkdirPrivate(dir);
  // These files go to CI artifacts and code scanning: same masking and owner-only mode as the
  // HTML and JSON reports.
  const safe = redactDeep(report, knownSecrets());
  const written: Partial<Record<ExtraReportFormat, string>> = {};
  for (const format of new Set(formats)) {
    if (format === "sarif") {
      const file = path.resolve(dir, SARIF_FILE_NAME);
      await writePrivateFile(file, JSON.stringify(toSarif(safe, sarifOptions), null, 2));
      written.sarif = file;
    } else if (format === "junit") {
      const file = path.resolve(dir, JUNIT_FILE_NAME);
      await writePrivateFile(file, toJunit(safe));
      written.junit = file;
    } else {
      throw new Error(
        `Unknown report format "${String(format)}". Use one of: ${EXTRA_REPORT_FORMATS.join(", ")}.`
      );
    }
  }
  return written;
}
