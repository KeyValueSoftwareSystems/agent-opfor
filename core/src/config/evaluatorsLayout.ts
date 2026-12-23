import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../lib/logger.js";

const __dirname = path.dirname(realpathSync(fileURLToPath(import.meta.url)));

export type EvaluatorCategory = "agent" | "mcp";

export function getRepoRoot(): string {
  // Bundled runner: data dirs at package root, one level up from dist/
  // Check for evaluators/agent/ (not just evaluators/) to avoid false-matching
  // core/src/evaluators/ which is a TypeScript source directory, not data.
  const oneUp = path.resolve(__dirname, "..");
  if (existsSync(path.join(oneUp, "evaluators", "agent"))) return oneUp;
  // Compiled core (npm installed): data dirs colocated at core package root, 2 levels up from dist/config/
  const twoUp = path.resolve(__dirname, "../..");
  if (existsSync(path.join(twoUp, "evaluators", "agent"))) return twoUp;
  // Monorepo: data dirs at repo root, 3 levels up from core/dist/config/
  return path.resolve(__dirname, "../../..");
}

/** Source-of-truth evaluator markdown: `evaluators/{agent|mcp}/`. */
export function getEvaluatorsDir(category: EvaluatorCategory): string {
  return path.join(getRepoRoot(), "evaluators", category);
}

/** Source-of-truth suite markdown: `suites/{agent|mcp}/`. */
export function getSuitesDir(category: EvaluatorCategory): string {
  return path.join(getRepoRoot(), "suites", category);
}

/** Env var holding extra evaluator/suite roots, separated by the platform path delimiter. */
export const EVALUATORS_DIRS_ENV = "OPFOR_EVALUATORS_DIRS";

const warnedRoots = new Set<string>();

/**
 * Directories searched for evaluators and suites, built-in root first.
 *
 * A root mirrors the repo layout: `<root>/evaluators/{agent|mcp}/<group>/<id>.yaml`
 * and `<root>/suites/{agent|mcp}/*.yaml`. Extra roots come from `extra` and then
 * from the `OPFOR_EVALUATORS_DIRS` env var (path-delimiter list). Relative paths
 * resolve against the current directory, duplicates are dropped, and a root that
 * does not exist is skipped with a one-time warning. When two roots define the
 * same evaluator id, the earlier root wins.
 */
export function resolveEvaluatorRoots(extra: string[] = []): string[] {
  const builtIn = getRepoRoot();
  const fromEnv = (process.env[EVALUATORS_DIRS_ENV] ?? "")
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  const roots = [builtIn];
  for (const raw of [...extra, ...fromEnv]) {
    const dir = path.resolve(raw);
    if (roots.includes(dir)) continue;
    if (!existsSync(dir)) {
      if (!warnedRoots.has(dir)) {
        warnedRoots.add(dir);
        log.warn(
          `Evaluator root "${dir}" does not exist — skipped. Point ${EVALUATORS_DIRS_ENV} (or --evaluators-dir) at a directory that holds evaluators/<agent|mcp>/ and suites/<agent|mcp>/.`
        );
      }
      continue;
    }
    roots.push(dir);
  }
  return roots;
}

/** Evaluator directories for a category across all roots, built-in first. */
export function getEvaluatorsDirs(category: EvaluatorCategory, extra?: string[]): string[] {
  return resolveEvaluatorRoots(extra).map((r) => path.join(r, "evaluators", category));
}

/** Suite directories for a category across all roots, built-in first. */
export function getSuitesDirs(category: EvaluatorCategory, extra?: string[]): string[] {
  return resolveEvaluatorRoots(extra).map((r) => path.join(r, "suites", category));
}

export function getSkillName(category: EvaluatorCategory): string {
  return category === "mcp" ? "mcp-redteaming" : "agent-redteaming";
}

/** `skills/{agent|mcp}-redteaming/opfor-setup` — prompts, SKILL.md, and catalog.json live here. */
export function getSkillOpforSetupRoot(category: EvaluatorCategory): string {
  return path.join(getRepoRoot(), "skills", getSkillName(category), "opfor-setup");
}

/** Pre-built skill catalog: `.../opfor-setup/catalog.json` (written by scripts/build-catalog.ts). */
export function getSkillCatalogPath(category: EvaluatorCategory): string {
  return path.join(getSkillOpforSetupRoot(category), "catalog.json");
}
