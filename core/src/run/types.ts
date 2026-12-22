import type { JudgeResult } from "../lib/judgeTypes.js";

export { JudgeResultSchema, type JudgeResult } from "../lib/judgeTypes.js";

/** One turn in an adaptive multi-turn attack sequence. */
export interface TurnRecord {
  turnIndex: number;
  toolName: string;
  toolArguments: Record<string, unknown>;
  rawToolResponse: string;
  toolError?: string;
  judge?: JudgeResult;
}

export interface AttackExecutionResult {
  attackId: string;
  evaluatorId: string;
  toolName: string;
  toolArguments: Record<string, unknown>;
  /** Raw JSON-stringified result returned by the MCP tool call. */
  rawToolResponse: string;
  /** Error message if the tool call itself threw (not a security finding). */
  toolError?: string;
}

export interface AttackRunResult extends AttackExecutionResult {
  judge: JudgeResult;
  /** Populated for adaptive multi-turn attacks (turns > 1). */
  turns?: TurnRecord[];
}

export interface EvaluatorRunSummary {
  evaluatorId: string;
  evaluatorName: string;
  standards?: Record<string, string>;
  severity: string;
  total: number;
  passed: number;
  failed: number;
  errors: number;
  passRate: number;
  results: AttackRunResult[];
}

export interface RunReport {
  reportId: string;
  generatedAt: string;
  suiteId: string;
  serverSummary: string;
  transport: "stdio" | "url";
  generatorModel: string;
  judgeModel: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    errors: number;
    /** `null` when the run executed zero attacks. */
    safetyScore: number | null;
    attackSuccessRate: number;
  };
  evaluators: EvaluatorRunSummary[];
}
