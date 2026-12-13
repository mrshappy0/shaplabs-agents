import { z } from 'zod';
import { createWorkflow, createStep } from '@mastra/core/workflows';
import type { Mastra } from '@mastra/core/mastra';
import { createFlowGate } from '../../autonomy/flow-gate';
import { MONITOR_HEARTBEAT_KEY, monitorBrainSchema, runMonitorWake, type MonitorThink } from '../../autonomy/monitor';
import { checkLlmHealth } from '../../autonomy/llm-health';
import { MONITORS } from '../../autonomy/monitors';
import { MONITOR_MODEL } from '../agents/monitor-agent';
import { BRAIN_TIMEOUT } from '../agents/timeouts';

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

/**
 * Flow control, the scheduler's backstop: one wake at a time, at most 60
 * starts an hour (extra ones wait). Covers heartbeats too.
 */
export const MONITOR_FLOW = { limit: 60, periodMs: 60 * 60_000 };
const gate = createFlowGate(MONITOR_FLOW);

/** Every 30 min (UTC): arm any monitor without a pending wake, check the models still work. No LLM. */
export const MONITOR_HEARTBEAT_SCHEDULE = {
  cron: '*/30 * * * *',
  timezone: 'UTC',
  inputData: { key: MONITOR_HEARTBEAT_KEY, wakeId: '' },
};

const wakeStep = createStep({
  id: 'monitor-wake',
  inputSchema: z.object({ key: z.string(), wakeId: z.string() }),
  outputSchema: z.object({ outcome: z.string() }),
  execute: async ({ inputData, mastra }) => {
    if (!mastra) throw new Error('Mastra instance not available in monitor step');
    const outcome = await gate.run(() => runMonitorWake(inputData, { think: monitorThink(mastra), monitors: MONITORS }));
    if (inputData.key === MONITOR_HEARTBEAT_KEY) await checkLlmHealth();
    return { outcome };
  },
});

/**
 * One wake of one monitor agent (Tower sentinel, media doctor, network
 * watcher, backup verifier, HA experiment). Started by Mastra's scheduler:
 *   - a scheduled wake: a one-off schedule (`runAt`) per monitor, key
 *     "<agent>:main", created by src/autonomy/schedule.ts;
 *   - the heartbeat schedule every 30 min, which arms any monitor without a
 *     pending wake (that's also how they start after a deploy). No LLM.
 */
export const monitorAgentsWorkflow = createWorkflow({
  id: 'monitor-agents-workflow',
  inputSchema: z.object({ key: z.string(), wakeId: z.string() }),
  outputSchema: z.object({ outcome: z.string() }),
  schedule: MONITOR_HEARTBEAT_SCHEDULE,
})
  .then(wakeStep)
  .commit();
