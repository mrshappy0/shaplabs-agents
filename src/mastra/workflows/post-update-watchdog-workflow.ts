import { z } from 'zod';
import { createWorkflow, createStep } from '@mastra/core/workflows';
import { createFlowGate } from '../../autonomy/flow-gate';
import { HEARTBEAT_KEY, brainOutputSchema, runWatchdogWake, type Think } from '../../autonomy/watchdog';
import { WATCHDOG_MODEL } from '../agents/watchdog-agent';
import { BRAIN_TIMEOUT } from '../agents/timeouts';
import type { Mastra } from '@mastra/core/mastra';

/** The real brain: the watchdog agent with structured output and hard limits on each call. */
export function mastraThink(mastra: Mastra): Think {
  return async (prompt) => {
    const agent = mastra.getAgent('watchdogAgent');
    const res = await agent.generate(prompt, {
      structuredOutput: { schema: brainOutputSchema },
      maxSteps: 1,
      modelSettings: { maxOutputTokens: 4000, timeout: BRAIN_TIMEOUT },
    });
    return {
      output: res.object,
      model: WATCHDOG_MODEL,
      inputTokens: res.totalUsage?.inputTokens ?? 0,
      outputTokens: res.totalUsage?.outputTokens ?? 0,
    };
  };
}

/**
 * Flow control, the scheduler's backstop under the code budgets: one wake at
 * a time, at most 30 starts an hour (extra ones wait, they aren't dropped).
 * Covers heartbeats too.
 */
export const WATCHDOG_FLOW = { limit: 30, periodMs: 60 * 60_000 };
const gate = createFlowGate(WATCHDOG_FLOW);

/** Every 30 min (UTC): re-arm lost wakes and close expired watches. No LLM. */
export const WATCHDOG_HEARTBEAT_SCHEDULE = {
  cron: '*/30 * * * *',
  timezone: 'UTC',
  inputData: { key: HEARTBEAT_KEY, wakeId: '' },
};

const wakeStep = createStep({
  id: 'watchdog-wake',
  inputSchema: z.object({ key: z.string(), wakeId: z.string() }),
  outputSchema: z.object({ outcome: z.string() }),
  execute: async ({ inputData, mastra }) => {
    if (!mastra) throw new Error('Mastra instance not available in watchdog step');
    const outcome = await gate.run(() => runWatchdogWake(inputData, { think: mastraThink(mastra) }));
    return { outcome };
  },
});

/**
 * One wake of the post-update watchdog. Started by Mastra's scheduler:
 *   - a scheduled wake: a one-off schedule (`runAt`) per watched container,
 *     created by src/autonomy/schedule.ts;
 *   - the heartbeat schedule every 30 min, which re-arms lost wakes and
 *     closes expired watches (no LLM).
 */
export const postUpdateWatchdogWorkflow = createWorkflow({
  id: 'post-update-watchdog-workflow',
  inputSchema: z.object({ key: z.string(), wakeId: z.string() }),
  outputSchema: z.object({ outcome: z.string() }),
  schedule: WATCHDOG_HEARTBEAT_SCHEDULE,
})
  .then(wakeStep)
  .commit();
