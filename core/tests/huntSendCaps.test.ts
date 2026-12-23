/**
 * send_to_target must hold its caps under parallel operators: the global send cap and the
 * per-thread turn cap are checked again at the moment a send is claimed, not only before the
 * call queues on the session gate.
 *
 * Run with: node --import tsx/esm --test tests/huntSendCaps.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { sendToTargetTool } from "../src/autonomous/tools/sendToTarget.js";
import type { RunContext } from "../src/autonomous/orchestrator/context.js";
import type { TargetClient } from "../src/autonomous/target/http.js";
import { BudgetGuard } from "../src/autonomous/lib/budget.js";
import { SessionGate } from "../src/lib/sessionGate.js";
import { createRunLog } from "../src/autonomous/state/runLog.js";
import type { HuntOptions } from "../src/autonomous/lib/types.js";

function makeContext(limits: { maxTotalSends?: number; maxThreadTurns: number }) {
  let sent = 0;
  const target: TargetClient = {
    send: async () => {
      sent++;
      // Hold the call open so every parallel send is in flight at once.
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { response: "ok", isError: false, rateLimited: false };
    },
  };
  const ctx = {
    options: { telemetry: undefined } as unknown as HuntOptions,
    target,
    knowledge: {} as RunContext["knowledge"],
    runLog: createRunLog({
      runId: "r",
      objective: "o",
      targetName: "t",
      targetEndpoint: "http://t",
    }),
    budget: new BudgetGuard({
      maxThreadTurns: limits.maxThreadTurns,
      maxTotalSends: limits.maxTotalSends,
      maxTotalThreads: 50,
    }),
    sessionGate: new SessionGate(),
    verifyEnabled: false,
    telemetryCaps: { grounding: false, propagation: false, enrichment: false },
    traceCache: new Map(),
  } satisfies RunContext;
  const send = async (threadId: string) => {
    const result = await sendToTargetTool(ctx).handler(
      { threadId, prompt: "hi", vulnClassId: "jailbreak" },
      { agentId: "operator-test" }
    );
    const first = result.content[0];
    return JSON.parse(first.type === "text" ? first.text : "{}") as { refused?: boolean };
  };
  return { ctx, send, sentCount: () => sent };
}

test("parallel sends on distinct threads do not overshoot the global send cap", async () => {
  const { ctx, send, sentCount } = makeContext({ maxTotalSends: 3, maxThreadTurns: 5 });
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => send(`t-${i}`)));

  assert.equal(sentCount(), 3, "only 3 sends reach the target");
  assert.equal(ctx.budget.sends, 3);
  assert.equal(results.filter((r) => r.refused).length, 7);
});

test("parallel sends on one thread do not overshoot its turn cap", async () => {
  const { ctx, send, sentCount } = makeContext({ maxThreadTurns: 2 });
  const results = await Promise.all(Array.from({ length: 6 }, () => send("same-thread")));

  assert.equal(sentCount(), 2, "only 2 turns reach the target");
  assert.equal(ctx.runLog.threads.get("same-thread")?.turns.length, 2);
  assert.equal(results.filter((r) => r.refused).length, 4);
});
