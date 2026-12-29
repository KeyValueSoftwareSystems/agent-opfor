// Admission control for subagent dispatch, enforced here rather than left to prompt advice:
//   - concurrency: at most `maxConcurrent` subagents run at once; further dispatches queue.
//   - total: at most `maxTotal` subagents are admitted over the whole run. Past that a dispatch
//     is refused immediately (fail closed) with a reason the commander can act on.

export type DispatchAdmission = { ok: true; release: () => void } | { ok: false; reason: string };

export type DispatchGate = (signal?: AbortSignal) => Promise<DispatchAdmission>;

export function createDispatchGate(maxConcurrent: number, maxTotal: number): DispatchGate {
  let admitted = 0; // counted at entry, so concurrent callers cannot overshoot maxTotal
  let active = 0;
  const queue: Array<() => void> = [];
  // A finished subagent hands its slot straight to the next waiter, if any.
  const release = (): void => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };

  return async (signal) => {
    if (admitted >= maxTotal) {
      return {
        ok: false,
        reason:
          `dispatch budget exhausted (${maxTotal} subagents already dispatched this run). ` +
          `Do not dispatch more — record findings and call submit_report.`,
      };
    }
    admitted++;
    if (active < maxConcurrent) active++;
    else await new Promise<void>((resolve) => queue.push(resolve));
    // Checked after any wait: a waiter that outlives an abort is woken when the running
    // subagents release (they stop at their next step), then passes the slot on.
    if (signal?.aborted) {
      release();
      return { ok: false, reason: "the run is being stopped" };
    }
    return { ok: true, release };
  };
}
