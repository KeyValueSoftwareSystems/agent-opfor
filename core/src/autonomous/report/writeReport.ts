// Write the HTML + JSON report into a per-run subfolder.

import { redactDeep, knownSecrets } from "../../lib/redact.js";
import { mkdirPrivate, writePrivateFile } from "../../lib/secureFs.js";
import path from "node:path";
import type { AutonomousReport } from "./types.js";
import { renderReportHtml } from "./html.js";

export interface ReportFiles {
  html: string;
  json: string;
  dir: string;
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "target"
  );
}

/** Report folder name — derivable at run start, so callers can create it upfront instead of relocating files later. */
export function reportDirFor(
  outputDir: string,
  params: { targetName: string; runId: string; startedAt: string }
): string {
  const compactTs = params.startedAt.replace(/[-:T.Z]/g, "").slice(0, 14);
  const slug = slugify(params.targetName);
  const shortId = params.runId.replace(/-/g, "").slice(0, 8);
  return path.resolve(outputDir, `hunt-report-${compactTs}-${slug}-${shortId}`);
}

export async function writeAutonomousReport(
  report: AutonomousReport,
  outputDir: string
): Promise<ReportFiles> {
  const dir = reportDirFor(outputDir, {
    targetName: report.target.name,
    runId: report.reportId,
    startedAt: report.startedAt,
  });
  await mkdirPrivate(dir);

  const slug = slugify(report.target.name);
  const htmlPath = path.join(dir, `${slug}-report.html`);
  const jsonPath = path.join(dir, `${slug}-report.json`);

  // Mask credentials in the written files only; the in-memory report is unchanged.
  const safe = redactDeep(report, knownSecrets());
  await writePrivateFile(htmlPath, renderReportHtml(safe));
  await writePrivateFile(jsonPath, JSON.stringify(safe, null, 2));

  return { html: htmlPath, json: jsonPath, dir };
}
