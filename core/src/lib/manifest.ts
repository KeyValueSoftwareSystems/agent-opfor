import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RunConfig, RunManifest } from "../execute/types.js";
import type { EvaluatorSpec } from "../evaluators/parseEvaluator.js";
import { buildEvaluatorIndex, discoverPatternFiles } from "../catalog/discoverEvaluators.js";
import { redactSecrets } from "./redact.js";

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** JSON with sorted object keys and no `undefined`, so equal values hash equally. */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : norm(x)));
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as object).sort()) {
        const val = (v as Record<string, unknown>)[k];
        if (val !== undefined && typeof val !== "function") out[k] = norm(val);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

/** SHA-256 of the canonical JSON form of `value`. */
export function hashJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

const SECRET_KEY = /^(api[-_]?key|token|secret|password|authorization|cookie|cookies)$/i;
const MAP_KEY = /^(headers|urlHeaders|env)$/;
const URL_KEY = /^(baseURL|endpoint|url)$/;

/** Drop userinfo and query string from a URL. Non-URLs are returned as they are. */
export function stripUrlSecrets(raw: string): string {
  try {
    const u = new URL(raw);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return raw;
  }
}

/**
 * Copy of a run config with credentials removed: secret-named fields and
 * header / env maps keep their keys but lose their values, URLs lose userinfo
 * and query strings, and key-shaped strings are masked. `apiKeyEnv` holds an
 * env var NAME, not a value, so it stays.
 */
export function redactConfigForHash(config: unknown): unknown {
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") {
      if (key && URL_KEY.test(key)) return redactSecrets(stripUrlSecrets(v));
      return redactSecrets(v);
    }
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (SECRET_KEY.test(k)) out[k] = "[redacted]";
        else if (MAP_KEY.test(k) && val && typeof val === "object" && !Array.isArray(val)) {
          out[k] = Object.fromEntries(Object.keys(val).map((name) => [name, "[redacted]"]));
        } else out[k] = walk(val, k);
      }
      return out;
    }
    return v;
  };
  return walk(config);
}

/** SHA-256 of the redacted, canonical run config. */
export function hashRunConfig(config: unknown): string {
  return hashJson(redactConfigForHash(config));
}

/**
 * Hash of an evaluator's source on disk. A lone YAML file hashes as its bytes,
 * so `sha256sum evaluator.yaml` reproduces it. A directory-form evaluator with
 * `patterns/*.yaml` hashes a sorted `<sha256>  <relative path>` listing of the
 * evaluator file and its pattern files.
 */
export async function hashEvaluatorSource(
  filePath: string,
  isDirectoryForm: boolean
): Promise<string> {
  const main = await readFile(filePath);
  const patterns = isDirectoryForm ? await discoverPatternFiles(path.dirname(filePath)) : [];
  if (patterns.length === 0) return sha256Hex(main);
  const lines = [`${sha256Hex(main)}  ${path.basename(filePath)}`];
  for (const p of patterns) {
    const rel = path.posix.join("patterns", path.basename(p.filePath));
    lines.push(`${sha256Hex(await readFile(p.filePath))}  ${rel}`);
  }
  return sha256Hex(lines.sort().join("\n"));
}

/** `{ id, sha256 }` for each evaluator in the run, in run order. */
export async function hashEvaluators(
  evaluators: EvaluatorSpec[],
  targetKind: "agent" | "mcp",
  preloaded: boolean
): Promise<Array<{ id: string; sha256: string }>> {
  const index = preloaded ? null : await buildEvaluatorIndex([targetKind]);
  const out: Array<{ id: string; sha256: string }> = [];
  for (const spec of evaluators) {
    const found = index?.get(spec.id);
    // Preloaded specs, and ids not found on disk, hash the in-memory spec instead.
    const sha256 = found
      ? await hashEvaluatorSource(found.filePath, found.isDirectoryForm)
      : hashJson(spec);
    out.push({ id: spec.id, sha256 });
  }
  return out;
}

let cachedVersion: string | undefined;

/** Version of the opfor core package, or "unknown" when package.json is not found. */
export async function readOpforVersion(): Promise<string> {
  if (cachedVersion) return cachedVersion;
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const raw = await readFile(path.join(here, "..", "..", "package.json"), "utf8");
    cachedVersion = (JSON.parse(raw) as { version?: string }).version ?? "unknown";
  } catch {
    cachedVersion = "unknown";
  }
  return cachedVersion;
}

function describeModel(llm: { provider: string; model: string; baseURL?: string }) {
  return {
    provider: llm.provider,
    model: llm.model,
    ...(llm.baseURL ? { baseUrl: stripUrlSecrets(llm.baseURL) } : {}),
  };
}

/** Assemble the reproducibility manifest for a finished run. */
export async function buildRunManifest(input: {
  config: RunConfig;
  evaluators: EvaluatorSpec[];
  startedAt: number;
  finishedAt: number;
}): Promise<RunManifest> {
  const { config } = input;
  return {
    opforVersion: await readOpforVersion(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    startedAt: new Date(input.startedAt).toISOString(),
    finishedAt: new Date(input.finishedAt).toISOString(),
    configSha256: hashRunConfig(config),
    models: {
      attacker: describeModel(config.attackerLlm),
      judge: describeModel(config.judgeLlm ?? config.attackerLlm),
    },
    evaluators: await hashEvaluators(
      input.evaluators,
      config.target.kind,
      config.selection.mode === "preloaded"
    ),
  };
}
