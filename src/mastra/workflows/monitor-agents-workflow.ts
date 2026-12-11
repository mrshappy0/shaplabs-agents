import { z } from 'zod';
import { init, createStep } from '@mastra/inngest';
import type { Mastra } from '@mastra/core/mastra';
import { inngest } from '../inngest';
import { MONITOR_HEARTBEAT_KEY, monitorBrainSchema, runMonitorWake, type MonitorThink } from '../../autonomy/monitor';
import { MONITORS } from '../../autonomy/monitors';
import { MONITOR_MODEL } from '../agents/monitor-agent';
import { BRAIN_TIMEOUT } from '../agents/timeouts';

const { createWorkflow } = init(inngest);

export function monitorThink(mastra: Mastra): MonitorThink {
  return async (prompt) => {
    const agent = mastra.getAgent('monitorAgent');
    const res = await agent.generate(prompt, {
      structuredOutput: { schema: monitorBrainSchema },
      maxSteps: 1,
      modelSettings: { maxOutputTokens: 4000, timeout: BRAIN_TIMEOUT },
    });
    return {
      output: res.object,
      model: MONITOR_MODEL,
      inputTokens: res.totalUsage?.inputTokens ?? 0,
      outputTokens: res.totalUsage?.outputTokens ?? 0,
    };
  };
}

const wakeStep = createStep({
  id: 'monitor-wake',
  inputSchema: z.object({ key: z.string(), wakeId: z.string() }),
  outputSchema: z.object({ outcome: z.string() }),
  execute: async ({ inputData, mastra }) => {
    if (!mastra) throw new Error('Mastra instance not available in monitor step');
    const outcome = await runMonitorWake(inputData, { think: monitorThink(mastra), monitors: MONITORS });
    return { outcome };
  },
});

/**
 * One wake of one monitor agent (Tower sentinel, media doctor, network
 * watcher, backup verifier, HA experiment). Started by:
 *   - a scheduled wake: event `workflow.monitor-agents-workflow` with a future
 *     `ts` and `key` = "<agent>:main" (src/autonomy/schedule.ts);
 *   - the cron heartbeat every 30 min, which arms any monitor without a
 *     pending wake (that's also how they start after a deploy). No LLM.
 *
 * Flow control is the scheduler's backstop: one wake at a time, at most 60
 * an hour (extra ones wait).
 */
export const monitorAgentsWorkflow = createWorkflow({
  id: 'monitor-agents-workflow',
  inputSchema: z.object({ key: z.string(), wakeId: z.string() }),
  outputSchema: z.object({ outcome: z.string() }),
  concurrency: { limit: 1 },
  throttle: { limit: 60, period: '1h' },
  cron: '*/30 * * * *',
  inputData: { key: MONITOR_HEARTBEAT_KEY, wakeId: '' },
})
  .then(wakeStep)
  .commit();
