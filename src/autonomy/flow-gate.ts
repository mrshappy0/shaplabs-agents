/**
 * Flow control for the agent wake workflows, in process.
 *
 * Inngest used to enforce `concurrency: { limit: 1 }` and a `throttle` on
 * these workflows. Mastra's scheduler has no flow control of its own: a due
 * schedule starts a run right away. This gate gives the same two guarantees
 * as a backstop under the code budgets (src/autonomy/budget.ts):
 *
 *   - one run at a time per gate (later ones queue behind it);
 *   - at most `limit` runs start in any `periodMs` window. Extra runs wait
 *     for a free slot; they aren't dropped.
 *
 * The queue lives in memory. A restart drops queued runs, but each wake's
 * pending entry stays in the agent state, so the 30-minute heartbeat sees it
 * overdue and re-arms it.
 */

export interface FlowGateOptions {
  /** Most runs allowed to start in one window. */
  limit: number;
  /** Window length in ms. */
  periodMs: number;
  /** Clock and timer, replaceable in tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface FlowGate {
  run<T>(fn: () => Promise<T>): Promise<T>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createFlowGate(opts: FlowGateOptions): FlowGate {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const starts: number[] = [];
  let tail: Promise<unknown> = Promise.resolve();

  async function waitForSlot(): Promise<void> {
    for (;;) {
      const t = now();
      while (starts.length > 0 && starts[0] <= t - opts.periodMs) starts.shift();
      if (starts.length < opts.limit) {
        starts.push(t);
        return;
      }
      await sleep(starts[0] + opts.periodMs - t);
    }
  }

  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      const result = tail.then(async () => {
        await waitForSlot();
        return fn();
      });
      // The next run waits for this one, whether it succeeds or fails.
      tail = result.catch(() => undefined);
      return result;
    },
  };
}
