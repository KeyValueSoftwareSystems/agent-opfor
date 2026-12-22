/**
 * Unit tests for the hunt dispatch gate.
 *
 * Run with: npm test --workspace=core
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createDispatchGate } from "../src/autonomous/lib/dispatchGate.js";

test("dispatch gate queues past maxConcurrent and admits the waiter on release", async () => {
  const acquire = createDispatchGate(1, 5);
  const first = await acquire();
  assert.equal(first.ok, true);

  let secondAdmitted = false;
  const secondP = acquire().then((admission) => {
    secondAdmitted = true;
    return admission;
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(secondAdmitted, false, "second dispatch waits while the first runs");

  if (first.ok) first.release();
  const second = await secondP;
  assert.equal(second.ok, true);
});

test("dispatch gate refuses past maxTotal (fail closed) with an actionable reason", async () => {
  const acquire = createDispatchGate(4, 2);
  assert.equal((await acquire()).ok, true);
  assert.equal((await acquire()).ok, true);
  const third = await acquire();
  assert.equal(third.ok, false);
  if (!third.ok) assert.match(third.reason, /submit_report/);
});

test("dispatch gate does not let a waiter outlive an abort", async () => {
  const acquire = createDispatchGate(1, 5);
  const first = await acquire();
  const controller = new AbortController();
  const waiting = acquire(controller.signal);
  controller.abort();
  // The running subagent stops at its next step and releases; the waiter is then refused.
  if (first.ok) first.release();
  const result = await waiting;
  assert.equal(result.ok, false);
  // The refused waiter passed its slot on, so a later dispatch is admitted without waiting.
  assert.equal((await acquire()).ok, true);
});
