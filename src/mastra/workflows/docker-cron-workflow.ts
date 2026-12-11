import { z } from 'zod';
import { createWorkflow, createStep } from '@mastra/core/workflows';

// The daily cron invokes the deterministic check workflow DIRECTLY rather than
// routing through the LLM manager agent.
//
// dockerUpdateCycleWorkflow already performs the full daily cycle on its own:
//   list → registry check → classify → auto-apply safe updates → post Discord report.
//
// Previously the cron called dockerManagerAgent and relied on the model to
// *decide* to run that workflow. That decision is exactly where the automated
// job was flaky — an LLM guessing whether a check was "needed". Going straight
// to the workflow makes the scheduled run deterministic: it always checks.
const runDailyCheckStep = createStep({
  id: 'Run daily Docker update check',
  inputSchema: z.object({}),
  outputSchema: z.object({ headline: z.string() }),
  execute: async ({ mastra }) => {
    if (!mastra) {
      throw new Error('Mastra instance not available in cron workflow step context');
    }

    const workflow = mastra.getWorkflow('dockerUpdateCycleWorkflow');
    const run = await workflow.createRun();
    // Quiet unless there is something to do: a daily "all up to date" post is noise.
    const result = await run.start({ inputData: { stateFilter: 'all', notify: 'actionable' } });

    // getWorkflow() is loosely typed, so read the report defensively.
    const headline =
      result.status === 'success'
        ? (result.result as { summary?: { headline?: string } })?.summary?.headline ??
          'Daily Docker update check complete.'
        : `Daily Docker update check finished with status: ${result.status}`;

    return { headline };
  },
});

/**
 * Every day at 18:00 UTC (12:00 MDT / 11:00 MST), on Mastra's built-in
 * scheduler. The schedule row lives in our LibSQL database (`wf_docker-cron-workflow`)
 * and is claimed with a compare-and-swap, so one tick runs once. A tick missed
 * while the container is down (deploy, restart) fires once on the first
 * scheduler tick after boot; several missed days still fire only once.
 * UTC is explicit so the time doesn't depend on the container's TZ.
 */
export const DAILY_CHECK_SCHEDULE = {
  cron: '0 18 * * *',
  timezone: 'UTC',
  inputData: {},
} as const;

export const dockerCronWorkflow = createWorkflow({
  id: 'docker-cron-workflow',
  inputSchema: z.object({}),
  outputSchema: z.object({ headline: z.string() }),
  schedule: DAILY_CHECK_SCHEDULE,
})
  .then(runDailyCheckStep)
  .commit();
