import { z } from 'zod';
import { init, createStep } from '@mastra/inngest';
import { inngest } from '../inngest';

const { createWorkflow } = init(inngest);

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

export const dockerCronWorkflow = createWorkflow({
  id: 'docker-cron-workflow',
  inputSchema: z.object({}),
  outputSchema: z.object({ headline: z.string() }),
  // Run every day at 12:00 PM MDT / 11:00 AM MST (18:00 UTC)
  cron: '0 18 * * *',
  // Temporary: run every 10 minutes for debugging
  // cron: '*/10 * * * *',
  inputData: {},
})
  .then(runDailyCheckStep)
  .commit();
