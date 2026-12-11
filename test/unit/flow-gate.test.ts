/**
 * The flow gate replaces Inngest's concurrency + throttle on the agent wake
 * workflows: one run at a time, at most N starts per window, extras wait.
 */
import { describe, expect, it } from 'vitest';
import { createFlowGate } from '../../src/autonomy/flow-gate';

function fakeClock() {
  let t = 0;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
    sleeps,
  };
}

describe('createFlowGate', () => {
  it('runs one at a time, in order', async () => {
    const gate = createFlowGate({ limit: 10, periodMs: 1000 });
    const log: string[] = [];
    let release!: () => void;
    const first = gate.run(async () => {
      log.push('a:start');
      await new Promise<void>((r) => (release = r));
      log.push('a:end');
    });
    const second = gate.run(async () => {
      log.push('b:start');
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toEqual(['a:start']);
    release();
    await Promise.all([first, second]);
    expect(log).toEqual(['a:start', 'a:end', 'b:start']);
  });

  it('keeps going after a failed run', async () => {
    const gate = createFlowGate({ limit: 10, periodMs: 1000 });
    await expect(gate.run(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(gate.run(async () => 'ok')).resolves.toBe('ok');
  });

  it('makes extra runs wait for a free slot instead of dropping them', async () => {
    const clock = fakeClock();
    const gate = createFlowGate({ limit: 2, periodMs: 60_000, now: clock.now, sleep: clock.sleep });
    const started: number[] = [];
    const run = () => gate.run(async () => void started.push(clock.now()));

    await run();
    clock.advance(10_000);
    await run();
    await run(); // third in the window: waits until the first start leaves it

    expect(started).toEqual([0, 10_000, 60_000]);
    expect(clock.sleeps).toEqual([50_000]);
  });
});
