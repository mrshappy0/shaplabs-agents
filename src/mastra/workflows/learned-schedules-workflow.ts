import { z } from 'zod';
import { createWorkflow, createStep } from '@mastra/core/workflows';
import { runNightly, runWeekly } from '../../learned/runner';
import { LEARNED_SCHEDULES } from '../../learned/use-cases';

/**
 * Two schedules on Mastra's built-in scheduler, UTC like every schedule here
 * (the house is in America/Denver; the jobs work out local dates themselves):
 *   - nightly 10:00 UTC = 03:00 MST / 04:00 MDT: score yesterday, plan today;
 *   - weekly Sunday 16:00 UTC = 09:00 MST / 10:00 MDT: the scorecard in Discord.
 * A run missed while the container was down fires once after boot; the
 * nightly job is idempotent (it replaces the day's calendar events and plan).
 */
export const LEARNED_SCHEDULES_CONFIG = [
  { id: 'learned-nightly', cron: '0 10 * * *', timezone: 'UTC', inputData: { job: 'nightly' as const } },
  { id: 'learned-weekly', cron: '0 16 * * 0', timezone: 'UTC', inputData: { job: 'weekly' as const } },
];

const inputSchema = z.object({ job: z.enum(['nightly', 'weekly']) });
const outputSchema = z.object({ summary: z.string() });

const runStep = createStep({
  id: 'learned-schedules-run',
  inputSchema,
  outputSchema,
  execute: async ({ inputData }) => {
    if (inputData.job === 'weekly') {
      const posted = await runWeekly(LEARNED_SCHEDULES);
      return { summary: `weekly: ${posted.length} report(s) posted` };
    }
    const results = await runNightly(LEARNED_SCHEDULES);
    return { summary: results.map((r) => `${r.id}: ${r.outcome}`).join('\n') || 'no learned schedules' };
  },
});

/**
 * Learned schedules (src/learned/): Home Assistant calendars planned from
 * learned usage, scored every night. Run by hand from Studio with
 * { job: 'nightly' } or { job: 'weekly' }.
 */
export const learnedSchedulesWorkflow = createWorkflow({
  id: 'learned-schedules-workflow',
  inputSchema,
  outputSchema,
  schedule: LEARNED_SCHEDULES_CONFIG,
})
  .then(runStep)
  .commit();
