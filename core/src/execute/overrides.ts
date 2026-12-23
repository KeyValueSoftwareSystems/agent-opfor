import type { Effort, EvaluatorOverride, RunConfig } from "./types.js";

export interface ResolvedEvaluatorSettings {
  transforms: string[];
  turns: number;
  effort: Effort;
}

/**
 * Merge `config.overrides[evaluatorId]` over the global run values.
 *
 * - `transforms`: an override REPLACES the global list (an empty list turns
 *   transforms off for that evaluator).
 * - `turns`: an explicit override wins, including over `turnMode: "single"`.
 *   Without one, `turnMode: "single"` yields 1, otherwise `config.turns`.
 * - `effort`: an override replaces `config.effort`.
 */
export function resolveEvaluatorOverrides(
  config: Pick<RunConfig, "transforms" | "overrides" | "turns" | "turnMode" | "effort">,
  evaluatorId: string
): ResolvedEvaluatorSettings {
  const override: EvaluatorOverride | undefined = Object.prototype.hasOwnProperty.call(
    config.overrides ?? {},
    evaluatorId
  )
    ? config.overrides?.[evaluatorId]
    : undefined;
  const globalTurns = config.turnMode === "single" ? 1 : config.turns;
  return {
    transforms: override?.transforms ?? config.transforms ?? [],
    turns: override?.turns ?? globalTurns,
    effort: override?.effort ?? config.effort,
  };
}
