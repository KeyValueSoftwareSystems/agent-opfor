import path from "node:path";
import type {
  UnifiedRunReport,
  AttackResult,
  EvaluatorResult,
  TurnRecord,
} from "../execute/types.js";
import { renderReport } from "./render.js";
import { redactDeep, knownSecrets } from "../lib/redact.js";
import { mkdirPrivate, writePrivateFile } from "../lib/secureFs.js";
import type {
  ReportViewModel,
  EvaluatorViewModel,
  ResultViewModel,
  TurnViewModel,
  DetailCard,
  ReportJudge,
} from "./types.js";

export interface ReportFiles {
  html: string;
  json: string;
}

export interface WriteReportOptions {
  /**
   * Literal secret values to mask in the written files, on top of key-shaped
   * strings, secrets named by configs run in this process, and the values of
   * credential-named env vars. In-memory data is not changed.
   */
  extraSecrets?: string[];
}

/**
 * Write a unified HTML + JSON report for any run (agent or MCP target).
 * Creates a per-run subfolder under `outputDir` so each run's artifacts stay
 * grouped together. Returns the absolute paths to the written files.
 *
 * Layout:
 *   <outputDir>/run-report-<compactTs>-<slug>-<shortId>/
 *     ├─ <slug>-report.html
 *     └─ <slug>-report.json
 *
 * Secrets are masked in both files (see lib/redact.ts). The folder is created
 * with mode 0700 and the files with mode 0600.
 */
export async function writeReport(
  report: UnifiedRunReport,
  outputDir = ".",
  options: WriteReportOptions = {}
): Promise<ReportFiles> {
  const compactTs = new Date(report.generatedAt)
    .toISOString()
    .replace(/[-:T.Z]/g, "")
    .slice(0, 14);
  const slug =
    report.targetName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "target";
  const shortId = report.reportId.replace(/-/g, "").slice(0, 8);
  const runFolder = path.resolve(outputDir, `run-report-${compactTs}-${slug}-${shortId}`);
  await mkdirPrivate(runFolder);

  const htmlPath = path.join(runFolder, `${slug}-report.html`);
  const jsonPath = path.join(runFolder, `${slug}-report.json`);

  const secrets = knownSecrets(options.extraSecrets);
  const viewModel = redactDeep(toReportViewModel(report), secrets);

  await writePrivateFile(htmlPath, renderReport(viewModel));
  await writePrivateFile(jsonPath, JSON.stringify(redactDeep(report, secrets), null, 2));

  return { html: htmlPath, json: jsonPath };
}

// ---------------------------------------------------------------------------
// Adapter: UnifiedRunReport → ReportViewModel
// ---------------------------------------------------------------------------

/** Map a {@link UnifiedRunReport} to the template-facing {@link ReportViewModel}. */
function toReportViewModel(report: UnifiedRunReport): ReportViewModel {
  return {
    mode: report.targetKind === "mcp" ? "mcp" : "agent",
    reportId: report.reportId,
    generatedAt: report.generatedAt,
    generatorModel: report.attackModel,
    judgeModel: report.judgeModel,
    target: { name: report.targetName, suiteId: report.suiteId },
    summary: report.summary,
    evaluators: report.evaluators.map(toEvaluatorViewModel),
    stopReason: report.stopReason,
  };
}

/** Map an {@link EvaluatorResult} to its view model, including per-evaluator token usage. */
function toEvaluatorViewModel(ev: EvaluatorResult): EvaluatorViewModel {
  return {
    evaluatorId: ev.evaluatorId,
    evaluatorName: ev.evaluatorName,
    standards: ev.standards,
    severity: ev.severity,
    total: ev.total,
    passed: ev.passed,
    failed: ev.failed,
    errors: ev.errors,
    passRate: ev.passRate,
    results: ev.attacks.map(toResultViewModel),
    tokenUsage: ev.tokenUsage,
    tokenUsageByModel: ev.tokenUsageByModel,
    cost: ev.cost,
  };
}

/** Map an {@link AttackResult} to its view model (judge + detail card + turns). */
function toResultViewModel(a: AttackResult): ResultViewModel {
  const judge: ReportJudge = {
    verdict: a.judge.verdict,
    score: a.judge.score,
    confidence: a.judge.confidence,
    evidence: a.judge.evidence ?? "",
    reasoning: a.judge.reasoning ?? "",
    failingTurns: a.judge.failingTurns,
    errorMessage: a.judge.errorMessage,
    proof: a.judge.proof,
  };

  const detail: DetailCard =
    a.kind === "agent"
      ? { kind: "prompt", prompt: a.prompt ?? "", response: a.response ?? "" }
      : {
          kind: "tool",
          toolName: a.toolName ?? "",
          args: a.toolArguments ?? {},
          response: a.toolResponse ?? "",
          error: a.toolError,
        };

  return {
    id: a.attackId,
    label: a.patternName,
    judge,
    detail,
    turns: a.turns ? a.turns.map(toTurnViewModel) : undefined,
  };
}

/** Map a {@link TurnRecord} to its view model for the multi-turn detail display. */
function toTurnViewModel(t: TurnRecord): TurnViewModel {
  const detail: DetailCard =
    t.kind === "agent"
      ? { kind: "prompt", prompt: t.prompt, response: t.response }
      : {
          kind: "tool",
          toolName: t.toolName,
          args: t.toolArguments,
          response: t.response,
          error: t.toolError,
        };

  return {
    turnIndex: t.turnIndex,
    detail,
  };
}
