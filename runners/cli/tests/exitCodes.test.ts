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
