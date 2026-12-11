import { z } from 'zod';
import { init, createStep } from '@mastra/inngest';
import { inngest } from '../inngest';
import { HEARTBEAT_KEY, brainOutputSchema, runWatchdogWake, type Think } from '../../autonomy/watchdog';
import { WATCHDOG_MODEL } from '../agents/watchdog-agent';
import { BRAIN_TIMEOUT } from '../agents/timeouts';
import type { Mastra } from '@mastra/core/mastra';

const { createWorkflow } = init(inngest);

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

const wakeStep = createStep({
  id: 'watchdog-wake',
  inputSchema: z.object({ key: z.string(), wakeId: z.string() }),
  outputSchema: z.object({ outcome: z.string() }),
  execute: async ({ inputData, mastra }) => {
    if (!mastra) throw new Error('Mastra instance not available in watchdog step');
    const outcome = await runWatchdogWake(inputData, { think: mastraThink(mastra) });
    return { outcome };
  },
});

/**
 * One wake of the post-update watchdog. Started by:
 *   - a scheduled wake: Inngest event `workflow.post-update-watchdog-workflow`
 *     with a future `ts` (src/autonomy/schedule.ts);
 *   - the cron heartbeat every 30 min, which re-arms lost wakes and closes
 *     expired watches (no LLM).
 *
 * Flow control is the scheduler's backstop under the code budgets: one wake
 * at a time, and at most 30 an hour (extra ones wait, they aren't dropped).
 * It applies to the event function, not the cron one.
 */
export const postUpdateWatchdogWorkflow = createWorkflow({
  id: 'post-update-watchdog-workflow',
  inputSchema: z.object({ key: z.string(), wakeId: z.string() }),
  outputSchema: z.object({ outcome: z.string() }),
  concurrency: { limit: 1 },
  throttle: { limit: 30, period: '1h' },
  cron: '*/30 * * * *',
  inputData: { key: HEARTBEAT_KEY, wakeId: '' },
})
  .then(wakeStep)
  .commit();
