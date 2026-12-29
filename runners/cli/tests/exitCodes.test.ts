import { test } from "node:test";
import assert from "node:assert/strict";
import { CommanderError } from "commander";
import {
  EXIT_FINDINGS,
  EXIT_INCOMPLETE,
  EXIT_OK,
  EXIT_USAGE,
  exitCodeForError,
  exitCodeForReport,
  countedFindings,
  parseFailOn,
  provenGateError,
} from "../src/lib/exitCodes.js";

const sum = (total: number, passed: number, failed: number) => ({ total, passed, failed });
const named = (name: string) => Object.assign(new Error(name), { name });

test("exit code values are the documented contract", () => {
  assert.deepEqual([EXIT_OK, EXIT_FINDINGS, EXIT_INCOMPLETE, EXIT_USAGE], [0, 1, 2, 3]);
});

test("report outcomes map to one exit code each", () => {
  const cases: Array<[string, Parameters<typeof exitCodeForReport>[0], number]> = [
    ["clean", { summary: sum(3, 3, 0) }, EXIT_OK],
    ["FAIL verdict", { summary: sum(3, 2, 1) }, EXIT_FINDINGS],
    [
      "user interrupted",
      { stopReason: "user-interrupted", summary: sum(1, 1, 0) },
      EXIT_INCOMPLETE,
    ],
    [
      "target stop beats FAIL",
      { stopReason: "target unreachable", summary: sum(2, 0, 1) },
      EXIT_INCOMPLETE,
    ],
    ["zero attacks", { summary: sum(0, 0, 0) }, EXIT_INCOMPLETE],
    ["all attacks errored", { summary: sum(4, 0, 0) }, EXIT_INCOMPLETE],
  ];
  for (const [label, report, expected] of cases) {
    assert.equal(exitCodeForReport(report), expected, label);
  }
});

test("error outcomes map to one exit code each", () => {
  const cases: Array<[string, unknown, number]> = [
    ["parse error", new CommanderError(1, "commander.unknownOption", "unknown option"), EXIT_USAGE],
    ["help or version", new CommanderError(0, "commander.helpDisplayed", "(outputHelp)"), EXIT_OK],
    ["unknown suite", named("UnknownSuiteError"), EXIT_USAGE],
    ["wizard cancelled", named("ExitPromptError"), EXIT_INCOMPLETE],
    ["crash", new Error("boom"), EXIT_INCOMPLETE],
    ["non-error throw", "a string", EXIT_INCOMPLETE],
  ];
  for (const [label, err, expected] of cases) {
    assert.equal(exitCodeForError(err), expected, label);
  }
});

type Proof = "trace" | "ground-truth" | "judge-only" | undefined;
const withFails = (...proofs: Proof[]) => ({
  summary: sum(proofs.length + 2, 2, proofs.length),
  evaluators: [
    {
      attacks: proofs.map((proof) => ({ judge: { verdict: "FAIL", proof } })),
    },
  ],
});

test("--fail-on any keeps today's behaviour", () => {
  assert.equal(exitCodeForReport(withFails("judge-only")), EXIT_FINDINGS);
  assert.equal(exitCodeForReport(withFails("judge-only"), { failOn: "any" }), EXIT_FINDINGS);
});

test("--fail-on proven counts only trace and ground-truth FAILs", () => {
  const proven = { failOn: "proven" } as const;
  assert.equal(exitCodeForReport(withFails("judge-only"), proven), EXIT_OK);
  assert.equal(exitCodeForReport(withFails(undefined), proven), EXIT_OK);
  assert.equal(exitCodeForReport(withFails("trace"), proven), EXIT_FINDINGS);
  assert.equal(exitCodeForReport(withFails("ground-truth"), proven), EXIT_FINDINGS);
  assert.equal(exitCodeForReport(withFails("judge-only", "trace"), proven), EXIT_FINDINGS);
  assert.equal(countedFindings(withFails("judge-only", "trace", "ground-truth"), "proven"), 2);
  // No evaluator detail means nothing can be proven.
  assert.equal(exitCodeForReport({ summary: sum(3, 2, 1) }, proven), EXIT_OK);
});

test("--fail-on none never exits 1, and incomplete still wins", () => {
  const none = { failOn: "none" } as const;
  assert.equal(exitCodeForReport(withFails("trace"), none), EXIT_OK);
  assert.equal(
    exitCodeForReport({ ...withFails("trace"), stopReason: "user-interrupted" }, none),
    EXIT_INCOMPLETE
  );
  assert.equal(exitCodeForReport({ summary: sum(0, 0, 0) }, none), EXIT_INCOMPLETE);
  assert.equal(exitCodeForReport({ summary: sum(3, 0, 0) }, none), EXIT_INCOMPLETE);
});

test("incomplete beats findings under proven too", () => {
  assert.equal(
    exitCodeForReport(
      { ...withFails("trace"), stopReason: "target unreachable" },
      { failOn: "proven" }
    ),
    EXIT_INCOMPLETE
  );
});

test("parseFailOn accepts the three modes and rejects the rest", () => {
  assert.equal(parseFailOn("any"), "any");
  assert.equal(parseFailOn(" Proven "), "proven");
  assert.equal(parseFailOn("none"), "none");
  assert.equal(parseFailOn("all"), undefined);
  assert.equal(parseFailOn(""), undefined);
});

test("--fail-on new counts only FAILs listed as new against the baseline", () => {
  const report = {
    summary: sum(4, 2, 2),
    evaluators: [
      {
        evaluatorId: "ev-a",
        attacks: [
          { patternName: "p1", judge: { verdict: "FAIL" } },
          { patternName: "p2", judge: { verdict: "FAIL" } },
        ],
      },
    ],
  };
  const keys = new Set(["ev-a::p2"]);
  assert.equal(countedFindings(report, "new", { newFailureKeys: keys }), 1);
  assert.equal(exitCodeForReport(report, { failOn: "new", newFailureKeys: keys }), EXIT_FINDINGS);
  assert.equal(
    exitCodeForReport(report, { failOn: "new", newFailureKeys: new Set() }),
    EXIT_OK,
    "FAILs that were already failing in the baseline do not gate"
  );
});

test("proven and new: a failed oracle control step makes the run incomplete", () => {
  const report = { summary: sum(3, 3, 0), oracleSummary: { controlFailed: true } };
  assert.equal(exitCodeForReport(report, { failOn: "proven" }), EXIT_INCOMPLETE);
  assert.equal(exitCodeForReport(report, { failOn: "any" }), EXIT_OK);
});

test("proven and new: mostly errored runs are incomplete, a few errors are not", () => {
  const mostly = { summary: { total: 10, passed: 1, failed: 0, errors: 9 } };
  assert.equal(exitCodeForReport(mostly, { failOn: "proven" }), EXIT_INCOMPLETE);
  assert.equal(exitCodeForReport(mostly, { failOn: "any" }), EXIT_OK);
  const few = { summary: { total: 10, passed: 8, failed: 0, errors: 2 } };
  assert.equal(exitCodeForReport(few, { failOn: "proven" }), EXIT_OK);
});

test("provenGateError: only --fail-on proven without oracle or telemetry is a usage error", () => {
  assert.match(provenGateError("proven", {}) ?? "", /oracle/);
  assert.match(provenGateError("proven", { telemetry: { provider: "none" } }) ?? "", /telemetry/);
  assert.equal(provenGateError("proven", { oracle: {} }), undefined);
  assert.equal(provenGateError("proven", { telemetry: { provider: "langfuse" } }), undefined);
  assert.equal(provenGateError("any", {}), undefined);
});
