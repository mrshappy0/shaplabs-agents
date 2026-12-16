/**
 * Docker Apply Updates Workflow
 *
 * Companion to docker-update-cycle-workflow.ts. While the check workflow discovers
 * and classifies available updates, *this* workflow actually applies them.
 *
 * Designed to chain directly from the check workflow's output — the
 * `containers` input matches the shape of `dockerReportSchema.safeToUpdate`
 * so you can pass that array in without any transformation.
 *
 * Steps
 * ─────
 *   Step 1  preflightCheckStep   → Re-fetches registry digests to confirm each
 *                                   container still needs an update. Stale entries
 *                                   (already updated, or registry error) are
 *                                   separated out so we never blindly restart.
 *
 *   Step 2  applyUpdatesStep     → Sends one Unraid updateContainer mutation per
 *                                   confirmed container, serially, and waits until
 *                                   the container runs a new image (the only reliable
 *                                   success signal) before starting the next one.
 *
 *   Step 3  verifyUpdatesStep    → Builds the report from those outcomes. No extra
 *                                   network calls.
 *
 * Safe-by-default
 * ───────────────
 *   • Top-level `dryRun` flag skips all mutations (steps 1 & 3 still run).
 *   • Preflight re-check means a stale report from hours ago won't cause a
 *     spurious restart.
 *   • Serial application lets Unraid handle each pull/restart cleanly.
 */

import { createWorkflow, createStep } from '@mastra/core/workflows';
import { noopObserve } from '@mastra/core/tools';
import { z } from 'zod';
import {
  listDockerContainers,
  checkRegistryUpdates,
  updateDockerContainer,
  notUpdatableByUnraid,
  type ListDockerContainersOutput,
  type CheckRegistryUpdatesOutput,
  type UpdateDockerContainerOutput,
} from '../tools/docker-tools';
import { notifyApplyReport } from '../../utils/discord-tools';
import { busyReason } from '../../utils/app-checks';
import { updateLog } from '../../utils/update-log';
import { startWatches } from '../../autonomy/watchdog';
import { noteBotUpdateEnded, noteBotUpdateStarted } from '../../autonomy/outside-updates';

// Minimal execution context for calling a tool's `execute` directly from a
// workflow step — see the note in docker-update-cycle-workflow.ts.
const toolCtx = { observe: noopObserve };

// ── Shared input item schema ──────────────────────────────────────────────────
//
// Intentionally a subset of dockerReportSchema.safeToUpdate — only the fields
// this workflow actually needs. Extra fields (notes, changesSummary, etc.) are
// safely ignored via z.object() strict-off defaults.

const updateCandidateSchema = z.object({
  containerName: z.string().describe('Exact container name as shown in Unraid'),
  currentVersion: z.string().optional().describe('Currently running version or tag (informational only)'),
  latestVersion: z.string().optional().describe('Expected latest version (informational only)'),
});

export type UpdateCandidate = z.infer<typeof updateCandidateSchema>;

// ── Step result schemas ───────────────────────────────────────────────────────

const confirmedContainerSchema = z.object({
  containerName: z.string(),
  dockerId: z.string().describe('Docker container ID (PrefixedID) from list-docker-containers — passed as containerId to the GraphQL mutation'),
  image: z.string().describe('Full image name without tag — passed to the update mutation'),
  tag: z.string().describe('Image tag — passed to the update mutation'),
  localDigest: z.string(),
  remoteDigest: z.string(),
  /** Running before the update. A stopped container stays stopped after one, which is not a regression. */
  wasRunning: z.boolean().optional(),
});

const skippedContainerSchema = z.object({
  containerName: z.string(),
  reason: z.string(),
});

const updateResultSchema = z.object({
  containerName: z.string(),
  success: z.boolean(),
  message: z.string(),
  error: z.string().optional(),
});

const verificationSchema = z.object({
  containerName: z.string(),
  verified: z.boolean(),
  localDigest: z.string().optional(),
  remoteDigest: z.string().optional(),
  /** Image the container ran before this update. */
  previousDigest: z.string().optional(),
  /** Running before the update (false: it was stopped, so it stays stopped). */
  wasRunning: z.boolean().optional(),
  note: z.string().optional(),
});

// ── Final report schema ───────────────────────────────────────────────────────

export const applyUpdatesReportSchema = z.object({
  appliedAt: z.string().describe('ISO 8601 timestamp when the workflow completed'),
  dryRun: z.boolean(),
  summary: z.object({
    requested: z.number().int(),
    confirmed: z.number().int().describe('Still needed an update at preflight time'),
    skipped: z.number().int().describe('Already up to date or preflight error'),
    succeeded: z.number().int(),
    failed: z.number().int(),
    verified: z.number().int().describe('Containers confirmed running a new image'),
    unverified: z.number().int().describe('Update still running on Unraid when we stopped waiting'),
    headline: z.string(),
  }),
  succeeded: z.array(updateResultSchema),
  failed: z.array(updateResultSchema),
  skipped: z.array(skippedContainerSchema),
  verification: z.array(verificationSchema),
});

export type ApplyUpdatesReport = z.infer<typeof applyUpdatesReportSchema>;

// ── Step 1: Preflight re-check ────────────────────────────────────────────────

const preflightCheckStep = createStep({
  id: 'preflight-check',
  description:
    'Re-fetches the live container list from Unraid and re-checks registry digests ' +
    'for each requested container. Separates containers that still need an update ' +
    '(confirmed) from those already up to date or unreachable (skipped). ' +
    'Deterministic — no AI.',
  inputSchema: z.object({
    containers: z.array(updateCandidateSchema),
    dryRun: z.boolean().optional(),
    reportMessageId: z.string().optional(),
  }),
  outputSchema: z.object({
    confirmed: z.array(confirmedContainerSchema),
    skipped: z.array(skippedContainerSchema),
    dryRun: z.boolean(),
  }),
  execute: async ({ inputData }) => {
    updateLog('apply.start', {
      containers: inputData.containers.map((c) => c.containerName),
      dryRun: inputData.dryRun ?? false,
    });
    const { containers, dryRun = false } = inputData;

    // Fetch the live container list so we have current imageId values
    const liveList = (await listDockerContainers.execute!(
      { stateFilter: null },
      toolCtx,
    )) as ListDockerContainersOutput;

    if (liveList.error) {
      // Can't validate anything — skip all to avoid blind updates
      return {
        confirmed: [],
        skipped: containers.map((c) => ({
          containerName: c.containerName,
          reason: `Could not fetch live container list: ${liveList.error}`,
        })),
        dryRun,
      };
    }

    // Build lookup by name
    const liveMap = new Map(liveList.containers.map((c) => [c.name, c]));

    // Identify which containers exist and aren't digest-pinned
    const checkable: Array<{ candidate: UpdateCandidate; live: ListDockerContainersOutput['containers'][number] }> = [];
    const skipped: z.infer<typeof skippedContainerSchema>[] = [];

    for (const candidate of containers) {
      const live = liveMap.get(candidate.containerName);
      if (!live) {
        skipped.push({
          containerName: candidate.containerName,
          reason: 'Container not found on Unraid — may have been removed or renamed.',
        });
        continue;
      }
      const unmanaged = notUpdatableByUnraid(live);
      if (unmanaged) {
        skipped.push({ containerName: candidate.containerName, reason: unmanaged });
        continue;
      }
      if (live.digestPin) {
        skipped.push({
          containerName: candidate.containerName,
          reason:
            'Container is digest-pinned — it cannot be updated via the Unraid API. ' +
            'Update the upstream compose file instead.',
        });
        continue;
      }
      checkable.push({ candidate, live });
    }

    if (checkable.length === 0) {
      return { confirmed: [], skipped, dryRun };
    }

    const BATCH_SIZE = 20;
    const allRegistryResults: CheckRegistryUpdatesOutput['results'] = [];

    for (let i = 0; i < checkable.length; i += BATCH_SIZE) {
      const batch = checkable.slice(i, i + BATCH_SIZE);
      const result = (await checkRegistryUpdates.execute!(
        {
          containers: batch.map(({ live }) => ({
            image: live.image,
            tag: live.tag,
            localImageId: live.imageId,
          })),
        },
        toolCtx,
      )) as CheckRegistryUpdatesOutput;
      allRegistryResults.push(...result.results);
    }

    // Match registry results back to containers
    const registryMap = new Map(
      allRegistryResults.map((r) => [`${r.image}:${r.tag}`, r]),
    );

    const confirmed: z.infer<typeof confirmedContainerSchema>[] = [];

    for (const { candidate, live } of checkable) {
      const key = `${live.image}:${live.tag}`;
      const reg = registryMap.get(key);

      if (!reg) {
        skipped.push({
          containerName: candidate.containerName,
          reason: 'No registry result returned during preflight — skipping to be safe.',
        });
        continue;
      }
      if (reg.error) {
        skipped.push({
          containerName: candidate.containerName,
          reason: `Registry preflight error: ${reg.error}`,
        });
        continue;
      }
      if (!reg.updateAvailable) {
        skipped.push({
          containerName: candidate.containerName,
          reason:
            'Already up to date at preflight time — digest matches remote. ' +
            'The check report may have been stale.',
        });
        continue;
      }

      confirmed.push({
        containerName: candidate.containerName,
        dockerId: live.dockerId,
        image: live.image,
        tag: live.tag,
        localDigest: reg.localDigest,
        remoteDigest: reg.remoteDigest ?? '',
        wasRunning: live.state.toLowerCase() === 'running',
      });
    }

    return { confirmed, skipped, dryRun };
  },
});

// ── Step 2: Apply updates (serial) ───────────────────────────────────────────
//
// How Unraid behaves (checked against unraid/api and unraid/webgui source):
//   • docker.updateContainer runs Unraid's update_container script synchronously:
//     pull → stop → remove → recreate from the template. A big pull takes minutes.
//   • Unraid's nginx gives /graphql the default 60 s read timeout, so long updates
//     come back as 504 while the script keeps running.
//   • The script exits 0 even when the pull fails or there is no template, so a
//     clean mutation response does not prove anything was updated.
//
// So the only reliable success signal is: the container now runs a different
// image than before. For every container we send ONE mutation, then watch the
// container list until its imageId changes (or we give up). Waiting here also
// keeps updates truly serial: the next mutation never starts while Unraid is
// still working on the previous container.

/** Polling knobs. Mutable so tests can make them instant. */
export const APPLY_TIMING = {
  /** Delay between container-list polls. */
  pollIntervalMs: 10_000,
  /** After a completed mutation: extra polls before declaring the image unchanged. */
  completedRechecks: 3,
  /** After an in-progress mutation: how long to wait for the new image. */
  inProgressTimeoutMs: 15 * 60_000,
};

/**
 * Containers with an update in progress in this process, across all apply runs.
 * The process is long-lived (one mastra container), so an in-memory set is enough.
 */
const applying = new Set<string>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const applyOutcomeSchema = z.object({
  containerName: z.string(),
  /** updated = new imageId observed; unchanged = Unraid finished but image is the same; pending = gave up waiting; rejected = mutation failed. */
  result: z.enum(['updated', 'unchanged', 'pending', 'rejected']),
  message: z.string(),
  previousImageId: z.string(),
  newImageId: z.string().optional(),
  expectedImageId: z.string().describe('Remote digest seen at preflight'),
  wasRunning: z.boolean().optional(),
});

type ApplyOutcome = z.infer<typeof applyOutcomeSchema>;

type LiveContainer = ListDockerContainersOutput['containers'][number];

async function findLiveContainer(name: string): Promise<LiveContainer | undefined | null> {
  const list = (await listDockerContainers.execute!({ stateFilter: null }, toolCtx)) as ListDockerContainersOutput;
  if (list.error) return null; // unknown — Unraid busy or unreachable
  return list.containers.find((c) => c.name === name);
}

/**
 * Poll Unraid until the container's imageId differs from `previousImageId`.
 * Returns the new imageId, or undefined when it never changed in time.
 */
async function waitForNewImage(
  name: string,
  previousImageId: string,
  opts: { attempts?: number; deadline?: number },
): Promise<string | undefined> {
  for (let i = 0; ; i++) {
    const live = await findLiveContainer(name);
    // undefined: container is mid-recreate (removed, not yet created). Keep waiting.
    if (live && live.imageId !== previousImageId) return live.imageId;

    const outOfAttempts = opts.attempts !== undefined && i + 1 >= opts.attempts;
    const pastDeadline = opts.deadline !== undefined && Date.now() >= opts.deadline;
    if (outOfAttempts || pastDeadline) return undefined;
    await sleep(APPLY_TIMING.pollIntervalMs);
  }
}

async function applyOne(container: z.infer<typeof confirmedContainerSchema>): Promise<ApplyOutcome> {
  const base = {
    containerName: container.containerName,
    previousImageId: container.localDigest,
    expectedImageId: container.remoteDigest,
    wasRunning: container.wasRunning,
  };

  const res = (await updateDockerContainer.execute!(
    {
      containerId: container.dockerId,
      containerName: container.containerName,
      image: container.image,
      tag: container.tag,
      dryRun: false,
    },
    toolCtx,
  )) as UpdateDockerContainerOutput;

  if (res.outcome === 'failed') {
    return { ...base, result: 'rejected', message: res.error ?? res.message };
  }

  let newImageId: string | undefined;
  if (res.outcome === 'completed') {
    newImageId =
      res.newImageId && res.newImageId !== container.localDigest
        ? res.newImageId
        : await waitForNewImage(container.containerName, container.localDigest, {
            attempts: APPLY_TIMING.completedRechecks,
          });
    if (!newImageId) {
      return {
        ...base,
        result: 'unchanged',
        message:
          'Unraid finished, but the container is still on the old image. The image pull probably failed ' +
          '(for example a registry rate limit) or the container has no Unraid template. ' +
          'Check the Docker log on Unraid.',
      };
    }
  } else {
    newImageId = await waitForNewImage(container.containerName, container.localDigest, {
      deadline: Date.now() + APPLY_TIMING.inProgressTimeoutMs,
    });
    if (!newImageId) {
      const mins = Math.round(APPLY_TIMING.inProgressTimeoutMs / 60_000);
      return {
        ...base,
        result: 'pending',
        message: `${res.message} Still on the old image after ${mins} min; check the Unraid Docker tab.`,
      };
    }
  }

  return {
    ...base,
    result: 'updated',
    newImageId,
    message:
      newImageId === container.remoteDigest
        ? 'Updated; now running the latest registry image.'
        : 'Updated to a new image (the registry has changed again since preflight).',
  };
}

const applyUpdatesStep = createStep({
  id: 'apply-updates',
  description:
    'Sends one Unraid updateContainer mutation per confirmed container, serially, and waits ' +
    'until the container runs a new image before moving on. Respects dryRun.',
  inputSchema: z.object({
    confirmed: z.array(confirmedContainerSchema),
    skipped: z.array(skippedContainerSchema),
    dryRun: z.boolean(),
  }),
  outputSchema: z.object({
    outcomes: z.array(applyOutcomeSchema),
    skipped: z.array(skippedContainerSchema),
    confirmedCount: z.number(),
    dryRun: z.boolean(),
  }),
  execute: async ({ inputData }) => {
    const { confirmed, skipped, dryRun } = inputData;
    const outcomes: ApplyOutcome[] = [];
    const locked: z.infer<typeof skippedContainerSchema>[] = [];

    // Serial — intentional. Do NOT convert to Promise.all.
    for (const container of confirmed) {
      if (dryRun) {
        outcomes.push({
          containerName: container.containerName,
          result: 'updated',
          message: `[dry-run] Would update ${container.image}:${container.tag}.`,
          previousImageId: container.localDigest,
          expectedImageId: container.remoteDigest,
        });
        continue;
      }
      // Don't restart an app that is in use (e.g. someone watching on Jellyfin).
      const busy = await busyReason(container.image);
      if (busy) {
        locked.push({ containerName: container.containerName, reason: busy });
        continue;
      }
      // Another run (cron auto-apply, a button, chat) is already updating it.
      // No await between this check and applying.add(), or two runs could both pass it.
      if (applying.has(container.containerName)) {
        locked.push({
          containerName: container.containerName,
          reason: 'Already being updated by another run; skipped so it is not updated twice.',
        });
        continue;
      }
      applying.add(container.containerName);
      // So the watchdog's heartbeat doesn't take this update for one made outside the bot.
      noteBotUpdateStarted(container.containerName);
      let endImage: string | undefined;
      const started = Date.now();
      updateLog('apply.container.start', { container: container.containerName, image: `${container.image}:${container.tag}` });
      try {
        const outcome = await applyOne(container);
        outcomes.push(outcome);
        // pending: it may still land (undefined keeps it counted as the bot's for a while).
        endImage =
          outcome.result === 'updated' ? outcome.newImageId
          : outcome.result === 'pending' ? undefined
          : outcome.previousImageId;
        updateLog('apply.container.done', {
          container: container.containerName,
          result: outcome.result,
          seconds: Math.round((Date.now() - started) / 1000),
          message: outcome.message,
        });
      } catch (err) {
        outcomes.push({
          containerName: container.containerName,
          result: 'pending',
          message: `Lost track of the update: ${err instanceof Error ? err.message : String(err)}`,
          previousImageId: container.localDigest,
          expectedImageId: container.remoteDigest,
        });
      } finally {
        applying.delete(container.containerName);
        noteBotUpdateEnded(container.containerName, endImage);
      }
    }

    return {
      outcomes,
      skipped: [...skipped, ...locked],
      confirmedCount: confirmed.length - locked.length,
      dryRun,
    };
  },
});

// ── Step 3: Build the report ──────────────────────────────────────────────────

const verifyUpdatesStep = createStep({
  id: 'verify-updates',
  description:
    'Turns the per-container outcomes into the final ApplyUpdatesReport. A container counts as ' +
    'succeeded only when Unraid is running it on a new image.',
  inputSchema: z.object({
    outcomes: z.array(applyOutcomeSchema),
    skipped: z.array(skippedContainerSchema),
    confirmedCount: z.number(),
    dryRun: z.boolean(),
  }),
  outputSchema: applyUpdatesReportSchema,
  execute: async ({ inputData }) => {
    const { outcomes, skipped, confirmedCount, dryRun } = inputData;

    const succeeded: z.infer<typeof updateResultSchema>[] = [];
    const failed: z.infer<typeof updateResultSchema>[] = [];
    const verification: z.infer<typeof verificationSchema>[] = [];

    for (const o of outcomes) {
      if (o.result === 'updated') {
        succeeded.push({ containerName: o.containerName, success: true, message: o.message });
        verification.push({
          containerName: o.containerName,
          verified: true,
          localDigest: o.newImageId,
          remoteDigest: o.expectedImageId,
          previousDigest: o.previousImageId,
          wasRunning: o.wasRunning,
          note: dryRun ? 'Dry run — nothing changed.' : 'New image confirmed on Unraid.',
        });
      } else if (o.result === 'pending') {
        verification.push({
          containerName: o.containerName,
          verified: false,
          localDigest: o.previousImageId,
          remoteDigest: o.expectedImageId,
          note: o.message,
        });
      } else {
        failed.push({ containerName: o.containerName, success: false, message: o.message, error: o.message });
      }
    }

    const pending = verification.filter((v) => !v.verified).length;

    const headline = dryRun
      ? `[dry-run] Would update ${succeeded.length} container(s) — no changes made.`
      : [
          `Updated ${succeeded.length} container(s).`,
          failed.length > 0 ? `${failed.length} failed.` : null,
          pending > 0 ? `${pending} still updating.` : null,
          skipped.length > 0 ? `${skipped.length} skipped.` : null,
        ]
          .filter(Boolean)
          .join(' ');

    return {
      appliedAt: new Date().toISOString(),
      dryRun,
      summary: {
        requested: confirmedCount + skipped.length,
        confirmed: confirmedCount,
        skipped: skipped.length,
        succeeded: succeeded.length,
        failed: failed.length,
        verified: succeeded.length,
        unverified: pending,
        headline,
      },
      succeeded,
      failed,
      skipped,
      verification,
    };
  },
});

// ── Discord notification step ─────────────────────────────────────────────────

const notifyDiscordStep = createStep({
  id: 'notify-discord',
  description: 'Posts the apply-updates report to Discord via webhook. Pass-through — the report is returned unchanged as the workflow output.',
  inputSchema: applyUpdatesReportSchema,
  outputSchema: applyUpdatesReportSchema,
  execute: async ({ inputData, getInitData }) => {
    const { reportMessageId } = (getInitData() ?? {}) as { reportMessageId?: string };
    updateLog('apply.done', {
      dryRun: inputData.dryRun,
      headline: inputData.summary.headline,
      updated: inputData.succeeded.map((c) => c.containerName),
      failed: inputData.failed.map((c) => `${c.containerName}: ${c.error ?? c.message}`),
      skipped: inputData.skipped.map((c) => `${c.containerName}: ${c.reason}`),
    });
    // Hand every container that really changed to the post-update watchdog.
    // startWatches never throws, so it can't fail the update report.
    if (!inputData.dryRun) {
      await startWatches(
        inputData.verification
          .filter((v) => v.verified)
          .map((v) => ({
            container: v.containerName,
            previousImageId: v.previousDigest,
            newImageId: v.localDigest,
            wasRunning: v.wasRunning,
          })),
      );
    }
    try {
      await notifyApplyReport(inputData, reportMessageId);
    } catch (err) {
      updateLog('apply.discord-failed', { error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    return inputData;
  },
});

// ── Workflow ──────────────────────────────────────────────────────────────────

export const dockerApplyUpdatesWorkflow = createWorkflow({
  id: 'docker-apply-updates-workflow',
  description:
    'Applies Docker container updates on Unraid. ' +
    'Step 1 re-checks registries (preflight guard against stale reports). ' +
    'Step 2 applies updates serially via Unraid GraphQL mutation. ' +
    'Step 3 verifies success by re-checking digests. ' +
    'Input containers array matches the safeToUpdate shape from docker-update-cycle-workflow ' +
    'so the two workflows chain naturally. Use dryRun: true to validate without changing anything.',
  inputSchema: z.object({
    containers: z
      .array(updateCandidateSchema)
      .describe(
        'Containers to update. Accepts the safeToUpdate array from docker-update-cycle-workflow directly. ' +
        'Only containerName is required — currentVersion and latestVersion are informational.',
      ),
    dryRun: z
      .boolean()
      .optional()
      .describe('When true, runs preflight and verification but skips all Unraid mutations. Defaults to false.'),
    reportMessageId: z
      .string()
      .optional()
      .describe("The check report's Discord message; the results are added to it instead of posted separately."),
  }),
  outputSchema: applyUpdatesReportSchema,
})
  .then(preflightCheckStep)
  .then(applyUpdatesStep)
  .then(verifyUpdatesStep)
  .then(notifyDiscordStep)
  .commit();
