/**
 * Fixed-interval request pacer for `opfor run`. Each caller reserves the next
 * free slot, so concurrent callers queue in order and requests never start
 * closer together than 60000 / requestsPerMinute milliseconds. The clock is
 * injectable so the spacing can be unit tested without real timers.
 */
import type { AgentSendOptions, AgentTarget } from "../targets/agentTarget.js";

export interface PacerClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realClock: PacerClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface RequestPacer {
  /** Resolves when the caller may send its request. */
  acquire(): Promise<void>;
}

export function createRequestPacer(
  requestsPerMinute: number,
  clock: PacerClock = realClock
): RequestPacer {
  if (!Number.isFinite(requestsPerMinute) || requestsPerMinute <= 0) {
    throw new Error(
      `rateLimit.requestsPerMinute must be a positive number, got ${requestsPerMinute}.`
    );
  }
  const intervalMs = 60_000 / requestsPerMinute;
  let nextFree = 0;
  return {
    async acquire(): Promise<void> {
      const now = clock.now();
      const slot = Math.max(now, nextFree);
      nextFree = slot + intervalMs;
      const wait = slot - now;
      if (wait > 0) await clock.sleep(wait);
    },
  };
}

/** Wrap an agent target so every `send` waits for a limiter slot first. */
export function withRequestPacing(target: AgentTarget, limiter: RequestPacer): AgentTarget {
  return {
    async send(prompt: string, options?: AgentSendOptions): Promise<string> {
      await limiter.acquire();
      return target.send(prompt, options);
    },
    close: () => target.close(),
  };
}
