import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequestPacer, withRequestPacing, type PacerClock } from "../src/lib/requestPacer.js";
import type { AgentTarget } from "../src/targets/agentTarget.js";

/** Fake clock: sleep advances time instantly and records each wait. */
function fakeClock() {
  let t = 1_000_000;
  const waits: number[] = [];
  const clock: PacerClock = {
    now: () => t,
    sleep: async (ms) => {
      waits.push(ms);
      t += ms;
    },
  };
  return { clock, waits, advance: (ms: number) => (t += ms), now: () => t };
}

test("first request is immediate, later ones are spaced 60000/rpm apart", async () => {
  const f = fakeClock();
  const limiter = createRequestPacer(30, f.clock); // 2000 ms apart
  const starts: number[] = [];
  for (let i = 0; i < 4; i++) {
    await limiter.acquire();
    starts.push(f.now());
  }
  assert.deepEqual(f.waits, [2000, 2000, 2000]);
  assert.deepEqual(
    starts.map((s) => s - starts[0]),
    [0, 2000, 4000, 6000]
  );
});

test("idle time counts toward the interval", async () => {
  const f = fakeClock();
  const limiter = createRequestPacer(60, f.clock); // 1000 ms apart
  await limiter.acquire();
  f.advance(1500);
  await limiter.acquire();
  assert.deepEqual(f.waits, []);
  await limiter.acquire();
  assert.deepEqual(f.waits, [1000]);
});

test("concurrent callers queue in order", async () => {
  const f = fakeClock();
  const limiter = createRequestPacer(60, f.clock);
  const start = f.now();
  await Promise.all([limiter.acquire(), limiter.acquire(), limiter.acquire()]);
  // The fake sleep advances time at call, so the second wait is measured from the
  // already-advanced clock; the slots are still 0, 1000 and 2000 ms after start.
  assert.deepEqual(f.waits, [1000, 1000]);
  assert.equal(f.now() - start, 2000);
});

test("rejects a non-positive rate", () => {
  assert.throws(() => createRequestPacer(0), /positive/);
  assert.throws(() => createRequestPacer(-5), /positive/);
});

test("withRequestPacing gates send and passes close through", async () => {
  const f = fakeClock();
  let closed = 0;
  const sent: string[] = [];
  const inner: AgentTarget = {
    send: async (p) => {
      sent.push(p);
      return `re:${p}`;
    },
    close: async () => {
      closed++;
    },
  };
  const target = withRequestPacing(inner, createRequestPacer(60, f.clock));
  assert.equal(await target.send("a"), "re:a");
  assert.equal(await target.send("b"), "re:b");
  assert.deepEqual(f.waits, [1000]);
  await target.close();
  assert.equal(closed, 1);
  assert.deepEqual(sent, ["a", "b"]);
});
