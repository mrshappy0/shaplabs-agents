/**
 * Tools the chat agent (dockerManagerAgent) uses instead of running the
 * workflows directly.
 *
 * Why: when the agent had the workflows as tools, a chat question such as
 * "anything to update?" ran the full check, which auto-applies every safe
 * update and posts the report and approval buttons. A question could restart
 * containers. Now:
 *   - check-docker-updates is report-only: no applies, no Discord posts; the
 *     agent answers in chat.
 *   - apply-docker-updates applies only the containers named, and the agent is
 *     told to call it only when the user explicitly asked.
 * Automatic applies happen only from the daily cron and /docker-check.
 */
import type { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import {
  applyUpdatesReportSchema,
  dockerApplyUpdatesWorkflow,
  type ApplyUpdatesReport,
} from '../workflows/docker-apply-updates-workflow';
import {
  dockerReportSchema,
  dockerUpdateCycleWorkflow,
  type DockerReport,
} from '../workflows/docker-update-cycle-workflow';

type WorkflowLike = {
  createRun: () => Promise<{ start: (args: { inputData: unknown }) => Promise<{ status: string; result?: unknown; error?: unknown }> }>;
};

/** Prefer the instance registered on Mastra (it has agents and storage attached). */
function workflow(context: unknown, id: 'dockerUpdateCycleWorkflow' | 'dockerApplyUpdatesWorkflow'): WorkflowLike {
  const mastra = (context as { mastra?: Mastra } | undefined)?.mastra;
  try {
    const registered = mastra?.getWorkflow?.(id);
    if (registered) return registered as unknown as WorkflowLike;
  } catch {
    // not registered (tests); fall back to the module instance
  }
  return (id === 'dockerUpdateCycleWorkflow' ? dockerUpdateCycleWorkflow : dockerApplyUpdatesWorkflow) as unknown as WorkflowLike;
}

async function runOrThrow<T>(wf: WorkflowLike, inputData: unknown): Promise<T> {
  const run = await wf.createRun();
  const res = await run.start({ inputData });
  if (res.status !== 'success') {
    const why = res.error instanceof Error ? res.error.message : String(res.error ?? res.status);
    throw new Error(`Workflow did not finish: ${why}`);
  }
  return res.result as T;
}

export const checkDockerUpdates = createTool({
  id: 'check-docker-updates',
  description:
    'Run a fresh Docker update check and return the report: safe updates, updates that need review ' +
    '(with warnings), skipped ones, compose pins, registry errors and up-to-date containers. ' +
    'Report only: it applies nothing and posts nothing to Discord.',
  inputSchema: z.object({}),
  outputSchema: dockerReportSchema,
  execute: async (_input, context): Promise<DockerReport> =>
    runOrThrow<DockerReport>(workflow(context, 'dockerUpdateCycleWorkflow'), {
      stateFilter: 'all',
      autoApply: false,
      notify: 'never',
    }),
});

export const applyDockerUpdates = createTool({
  id: 'apply-docker-updates',
  description:
    'Update the named containers on Unraid (or simulate it with dryRun). Re-checks each container ' +
    'first and reports what was updated, failed, skipped or is still updating. ONLY call this when ' +
    "the user's latest message explicitly asks to update these specific containers (or says to apply " +
    'the updates you just listed). Never call it on your own initiative.',
  inputSchema: z.object({
    containerNames: z.array(z.string()).min(1).describe('Exact container names, as shown in the check report.'),
    dryRun: z.boolean().optional().describe('true = only show what would happen.'),
  }),
  outputSchema: applyUpdatesReportSchema,
  execute: async ({ containerNames, dryRun }, context): Promise<ApplyUpdatesReport> =>
    runOrThrow<ApplyUpdatesReport>(workflow(context, 'dockerApplyUpdatesWorkflow'), {
      containers: containerNames.map((containerName) => ({ containerName })),
      dryRun: dryRun ?? false,
    }),
});
