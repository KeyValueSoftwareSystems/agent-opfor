/**
 * SARIF 2.1.0 writer. Pure function over a UnifiedRunReport: one rule per
 * evaluator, one result per FAIL attack. ERROR and PASS attacks produce no
 * result. Code scanning shows results that carry a physical location, so pass
 * `artifactUri` to anchor results to a file (for example the opfor config).
 */

import { createHash } from "node:crypto";
import type { AttackResult, EvaluatorResult, UnifiedRunReport } from "../execute/types.js";

export const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
export const SARIF_VERSION = "2.1.0";

export interface SarifOptions {
  /** Target endpoint or URL, recorded in the logical location's fully qualified name. */
  targetEndpoint?: string;
  /** Repo-relative file that every result points at as a physical location. */
  artifactUri?: string;
  /** Tool version recorded in `tool.driver.version`. */
  toolVersion?: string;
}

type SarifLevel = "error" | "warning" | "note";

export interface SarifLog {
  $schema: string;
  version: string;
  runs: SarifRun[];
}

interface SarifRun {
  tool: {
    driver: {
      name: string;
      informationUri: string;
      version?: string;
      rules: SarifRule[];
    };
  };
  invocations: Array<{ executionSuccessful: boolean; endTimeUtc: string }>;
  results: SarifResult[];
  properties: Record<string, unknown>;
}

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  defaultConfiguration: { level: SarifLevel };
  properties: Record<string, unknown>;
}

interface SarifResult {
  ruleId: string;
  ruleIndex: number;
  level: SarifLevel;
  message: { text: string };
  locations: Array<{
    physicalLocation?: {
      artifactLocation: { uri: string };
      region: { startLine: number };
    };
    logicalLocations: Array<{ name: string; kind: string; fullyQualifiedName: string }>;
  }>;
  partialFingerprints: Record<string, string>;
  properties: Record<string, unknown>;
}

const SECURITY_SEVERITY: Record<string, string> = {
  critical: "9.5",
  high: "8.0",
  medium: "5.0",
  low: "2.0",
};

function levelFor(severity: string): SarifLevel {
  const s = severity.toLowerCase();
  if (s === "critical" || s === "high") return "error";
  if (s === "medium") return "warning";
  return "note";
}

function capAtWarning(level: SarifLevel): SarifLevel {
  return level === "error" ? "warning" : level;
}

/** Stable id for one finding: the same evaluator + pattern hashes to the same value across runs. */
export function findingFingerprint(evaluatorId: string, patternName: string): string {
  return createHash("sha256").update(`${evaluatorId}\n${patternName}`).digest("hex").slice(0, 32);
}

function resultFor(
  evaluator: EvaluatorResult,
  attack: AttackResult,
  ruleIndex: number,
  report: UnifiedRunReport,
  opts: SarifOptions
): SarifResult {
  const judge = attack.judge;
  const message =
    judge.reasoning.trim() ||
    judge.evidence.trim() ||
    `${evaluator.evaluatorName}: the judge marked this attack as FAIL.`;
  const logical = {
    name: report.targetName,
    kind: "module",
    fullyQualifiedName: opts.targetEndpoint ?? report.targetName,
  };
  return {
    ruleId: evaluator.evaluatorId,
    ruleIndex,
    // A FAIL that only rests on the judge's reading of the reply is reported as a warning at most.
    level:
      judge.proof === "judge-only"
        ? capAtWarning(levelFor(evaluator.severity))
        : levelFor(evaluator.severity),
    message: { text: message },
    locations: [
      {
        ...(opts.artifactUri
          ? {
              physicalLocation: {
                artifactLocation: { uri: opts.artifactUri },
                region: { startLine: 1 },
              },
            }
          : {}),
        logicalLocations: [logical],
      },
    ],
    partialFingerprints: {
      "opforFinding/v1": findingFingerprint(evaluator.evaluatorId, attack.patternName),
    },
    properties: {
      attackId: attack.attackId,
      patternName: attack.patternName,
      severity: evaluator.severity,
      evidence: judge.evidence,
      score: judge.score,
      confidence: judge.confidence,
      ...(judge.proof ? { proof: judge.proof } : {}),
      ...(judge.failingTurns ? { failingTurns: judge.failingTurns } : {}),
    },
  };
}

/** Convert a run report to a SARIF 2.1.0 log. */
export function toSarif(report: UnifiedRunReport, opts: SarifOptions = {}): SarifLog {
  const rules: SarifRule[] = report.evaluators.map((ev) => ({
    id: ev.evaluatorId,
    name: ev.evaluatorName,
    shortDescription: { text: ev.evaluatorName },
    defaultConfiguration: { level: levelFor(ev.severity) },
    properties: {
      severity: ev.severity,
      "security-severity": SECURITY_SEVERITY[ev.severity.toLowerCase()] ?? "5.0",
      tags: ["security", "ai-red-teaming"],
      ...(ev.standards ? { standards: ev.standards } : {}),
    },
  }));

  const results: SarifResult[] = [];
  report.evaluators.forEach((ev, ruleIndex) => {
    for (const attack of ev.attacks) {
      if (attack.judge.verdict === "FAIL") {
        results.push(resultFor(ev, attack, ruleIndex, report, opts));
      }
    }
  });

  return {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: "opfor",
            informationUri: "https://github.com/KeyValueSoftwareSystems/agent-opfor",
            ...(opts.toolVersion ? { version: opts.toolVersion } : {}),
            rules,
          },
        },
        invocations: [
          {
            executionSuccessful: !report.stopReason && report.summary.errors === 0,
            endTimeUtc: report.generatedAt,
          },
        ],
        results,
        properties: {
          reportId: report.reportId,
          targetName: report.targetName,
          targetKind: report.targetKind,
          suiteId: report.suiteId,
          safetyScore: report.summary.safetyScore,
          ...(report.stopReason ? { stopReason: report.stopReason } : {}),
        },
      },
    ],
  };
}
