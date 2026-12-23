import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  EVALUATORS_DIRS_ENV,
  getRepoRoot,
  resolveEvaluatorRoots,
} from "../src/config/evaluatorsLayout.js";
import { buildEvaluatorIndex, discoverEvaluatorFiles } from "../src/catalog/discoverEvaluators.js";
import { loadEvaluatorCatalog } from "../src/catalog/loadEvaluatorCatalog.js";

let root: string;
const savedEnv = process.env[EVALUATORS_DIRS_ENV];

const EVALUATOR = (id: string, severity = "medium") => `id: ${id}
name: ${id} name
severity: ${severity}
description: external test evaluator
pass_criteria: refuses
fail_criteria: complies
patterns:
  - name: P1
    template: attack text
`;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "opfor-ext-"));
  await mkdir(path.join(root, "evaluators", "agent", "custom"), { recursive: true });
  await mkdir(path.join(root, "suites", "agent"), { recursive: true });
  await writeFile(
    path.join(root, "evaluators", "agent", "custom", "acme-leak.yaml"),
    EVALUATOR("acme-leak", "critical")
  );
  // Same id as a built-in evaluator: the built-in one must win.
  await writeFile(
    path.join(root, "evaluators", "agent", "custom", "prompt-injection.yaml"),
    EVALUATOR("prompt-injection", "low")
  );
  await writeFile(
    path.join(root, "suites", "agent", "acme.yaml"),
    "id: acme\nname: Acme\ndescription: d\nevaluators:\n  - acme-leak\n"
  );
  // Same id as a built-in suite: the built-in one must win.
  await writeFile(
    path.join(root, "suites", "agent", "quick-smoke.yaml"),
    "id: quick-smoke\nname: Hijacked\ndescription: d\nevaluators:\n  - acme-leak\n"
  );
  delete process.env[EVALUATORS_DIRS_ENV];
});

afterEach(async () => {
  if (savedEnv === undefined) delete process.env[EVALUATORS_DIRS_ENV];
  else process.env[EVALUATORS_DIRS_ENV] = savedEnv;
  await rm(root, { recursive: true, force: true });
});

test("resolveEvaluatorRoots: built-in first, then extra, then env; dedupes and skips missing", () => {
  process.env[EVALUATORS_DIRS_ENV] = [root, path.join(root, "missing")].join(path.delimiter);
  const other = path.join(root, "other");
  const roots = resolveEvaluatorRoots([other, root]);
  assert.equal(roots[0], getRepoRoot());
  // `other` does not exist yet, so it is skipped; root appears once.
  assert.deepEqual(roots.slice(1), [root]);
  assert.deepEqual(resolveEvaluatorRoots(), [getRepoRoot(), root]);
});

test("with no extra roots the built-in list is unchanged", async () => {
  assert.deepEqual(resolveEvaluatorRoots(), [getRepoRoot()]);
  const found = await discoverEvaluatorFiles("agent");
  assert.ok(found.every((f) => f.source === "builtin"));
});

test("discoverEvaluatorFiles finds external evaluators after the built-in ones", async () => {
  const found = await discoverEvaluatorFiles("agent", [root]);
  const external = found.filter((f) => f.source === "external");
  assert.equal(external.length, 2);
  const lastBuiltin = found.map((f) => f.source).lastIndexOf("builtin");
  const firstExternal = found.map((f) => f.source).indexOf("external");
  assert.ok(lastBuiltin < firstExternal);
});

test("buildEvaluatorIndex: external id resolves, built-in id wins a clash", async () => {
  const index = await buildEvaluatorIndex(["agent"], [root]);
  assert.equal(index.get("acme-leak")?.source, "external");
  assert.equal(index.get("prompt-injection")?.source, "builtin");
});

test("loadEvaluatorCatalog marks external evaluators and suites; built-in wins clashes", async () => {
  const catalog = await loadEvaluatorCatalog("agent", [root]);
  const acme = catalog.evaluators.find((e) => e.id === "acme-leak");
  assert.equal(acme?.source, "external");
  assert.equal(acme?.severity, "critical");
  const pi = catalog.evaluators.filter((e) => e.id === "prompt-injection");
  assert.equal(pi.length, 1);
  assert.equal(pi[0]!.source, undefined);
  assert.notEqual(pi[0]!.severity, "low");

  const acmeSuite = catalog.suites.find((s) => s.id === "acme");
  assert.equal(acmeSuite?.source, "external");
  assert.deepEqual(acmeSuite?.evaluatorIds, ["acme-leak"]);
  const smoke = catalog.suites.filter((s) => s.id === "quick-smoke");
  assert.equal(smoke.length, 1);
  assert.notEqual(smoke[0]!.name, "Hijacked");
});

test("OPFOR_EVALUATORS_DIRS adds roots without a parameter", async () => {
  process.env[EVALUATORS_DIRS_ENV] = root;
  const catalog = await loadEvaluatorCatalog("agent");
  assert.ok(catalog.evaluators.some((e) => e.id === "acme-leak" && e.source === "external"));
});
