import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { UnifiedRunReport } from "../execute/types.js";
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
  await mkdir(dir, { recursive: true });
  const written: Partial<Record<ExtraReportFormat, string>> = {};
  for (const format of new Set(formats)) {
    if (format === "sarif") {
      const file = path.resolve(dir, SARIF_FILE_NAME);
      await writeFile(file, JSON.stringify(toSarif(report, sarifOptions), null, 2), "utf8");
      written.sarif = file;
    } else if (format === "junit") {
      const file = path.resolve(dir, JUNIT_FILE_NAME);
      await writeFile(file, toJunit(report), "utf8");
      written.junit = file;
    } else {
      throw new Error(
        `Unknown report format "${String(format)}". Use one of: ${EXTRA_REPORT_FORMATS.join(", ")}.`
      );
    }
  }
  return written;
}
