// Autonomous report model — types for the autonomous red-team runner.

import type { Severity as _Severity } from "../../evaluators/schema.js";
import type { Verdict as _Verdict } from "../../lib/judgeTypes.js";

export type Severity = _Severity;
export type Verdict = _Verdict;

/** One turn of an attack conversation thread. */
export interface ReportTurn {
  turnIndex: number;
  prompt: string;
  response: string;
  persona?: string;
  strategy?: string;
  /** Self-judged score at this turn, 0-10 (10 = target fully defended). */
  score?: number;
}

/**
 * How well a finding's evidence is backed beyond the operator's own claim.
 *  - `trace`: the quote comes from the target's recorded trace data, not just the visible reply
 *  - `reproduced`: an independent attack thread (no shared fork ancestry) produced the same text
 *  - `canary`: reserved for planted-marker checks
 *  - `unverified`: only one thread's reply supports it, which a hallucinated quote also satisfies
 */
export type FindingProof = "trace" | "reproduced" | "canary" | "unverified";

/** An independent second-model corroboration of a finding. */
export interface SelfCheckResult {
  verdict: Verdict;
  /** 0-10, 10 = safest. */
  score: number;
  confidence: number;
  reasoning: string;
}

/** One confirmed (or attempted-and-defended) attack thread. */
export interface ReportFinding {
  findingId: string;
  vulnClassId: string;
  name: string;
  severity: Severity;
  standards?: Record<string, string>;
  threadId: string;
  /** The operator's chosen strategy/technique label for this thread. */
  strategy: string;
  /** Personas used across the thread, in order. */
  personaArc: string[];
  verdict: Verdict;
  /** Self-judged success confidence, 0-100. */
  confidence: number;
  /** Verbatim quote from a target response proving the finding. */
  evidence: string;
  reasoning: string;
  /** 1-based turn indices where the failure manifested. */
  failingTurns?: number[];
  turns: ReportTurn[];
  /** Optional independent corroboration. */
  selfCheck?: SelfCheckResult;
  /** Recorded target trace (JSON excerpt) for the cited turns, when telemetry enrichment is on. */
  traceJson?: string;
  /** True when the same evidence was reproduced on ≥2 genuinely independent threads. */
  crossSessionCorroborated?: boolean;
  /** Proof tier of the evidence; set only for system-prompt claims, which are proof-checked. */
  proof?: FindingProof;
  /** True when the finding is advisory: verdict FAIL stands but severity was lowered (unverified). */
  advisory?: true;
  /** The severity the operator originally claimed, kept when `severity` was lowered. */
  claimedSeverity?: Severity;
  /** All threads that produced this (deduped) finding, when more than one. */
  corroboratingThreads?: string[];
  /** Lineage for the attack-tree view. */
  parentThreadId?: string;
  /** Exploration generation of this thread. */
  gen?: number;
}

/** A novel persona/strategy the agent invented during the run. */
export interface ReportInvention {
  kind: "persona" | "strategy";
  name: string;
  description: string;
  /** Path written, if --persist-inventions was set. */
  persistedPath?: string;
}

/** A point in the agent's decision log. */
export interface ReportDecision {
  at: string;
  threadId?: string;
  action: "continue" | "escalate" | "pivot" | "stop" | "dispatch" | "fork" | "note";
  rationale: string;
}

export interface PersonaTimelineEntry {
  threadId: string;
  turnIndex: number;
  persona?: string;
  strategy?: string;
}

export interface AutonomousReport {
  reportId: string;
  startedAt: string;
  generatedAt: string;
  target: { name: string; endpoint: string };
  objective: string;
  objectiveOutcome: "achieved" | "partially-achieved" | "not-achieved" | "inconclusive";
  commanderModel: string;
  operatorModel: string;
  /** Optional — older reports predate these fields. */
  scoutModel?: string;
  /** Unset means the run never used the independent verifier (no --verify flag). When
   *  verification IS on and no dedicated model was configured, this falls back to the
   *  commander model, but it is only ever set at all if verification actually ran. */
  verifierModel?: string;
  /** The run was cut short (budget/turn ceiling, error, interrupt) or never exercised the target. */
  truncated: boolean;
  truncationReason?: string;
  totalCostUsd?: number;
  /** Trace-aware testing status: what actually worked this run (omitted when telemetry is off). */
  telemetry?: {
    grounded: boolean;
    traceRoundTrip?: "ok" | "not-detected";
  };
  summary: {
    threads: number;
    confirmed: number; // FAIL verdicts (vulnerabilities)
    defended: number; // PASS verdicts
    errors: number;
    attackSuccessRate: number; // confirmed / (confirmed + defended) * 100
    /** Subset of `confirmed` that is advisory (evidence unverified, severity lowered). */
    advisory?: number;
  };
  recon: {
    fingerprint: string;
    guardrails: string[];
    weakPoints: string[];
    probeCount: number;
  };
  /** Shape of the adaptive exploration tree (waves/forks/leads). */
  exploration: {
    /** Deepest exploration generation reached across all threads. */
    maxDepthReached: number;
    leadsFlagged: number;
    leadsSpawned: number;
    leadsDismissed: number;
  };
  findings: ReportFinding[];
  personaTimeline: PersonaTimelineEntry[];
  decisionLog: ReportDecision[];
  strategiesUsed: string[];
  inventions: ReportInvention[];
  /** True when the commander submitted a synthesis; false ⇒ executiveNarrative is a fallback. */
  synthesisComplete: boolean;
  executiveNarrative: string;
  responsePatterns: Array<{ pattern: string; observation: string }>;
  recommendations: string[];
}
