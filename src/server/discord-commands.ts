/**
 * What our slash commands and approval buttons do, independent of how Discord
 * delivered them.
 *
 * Two transports call into this file:
 *   - discord-channel.ts: Mastra Channels, interactions over the Gateway
 *     (used when the app has no Interactions Endpoint URL in the Discord portal)
 *   - discord-route.ts:   the legacy HTTP interactions endpoint (/discord)
 *
 * Both answer through an InteractionReply built from the interaction token.
 */

import type { Mastra } from '@mastra/core/mastra';
import { Memory } from '@mastra/memory';
import { getPending, removeContainerFromPending } from '../utils/discord-pending';
import type { ApplyUpdatesReport } from '../mastra/workflows/docker-apply-updates-workflow';
import { editInteractionResponse, followupMessage, clearChannelMessages } from '../utils/discord-bot';
import { isApproverId } from '../utils/discord-approvers';
import { storage } from '../mastra/storage';
import { AGENT_IDS, AGENTS, MONITOR_IDS, isAgentId, type AgentId } from '../autonomy/config';
import { setPaused } from '../autonomy/budget';
import { readStore } from '../autonomy/state';
import { refreshPresence, renderStatus } from '../autonomy/presence';
import { resumeWatches, WATCHDOG } from '../autonomy/watchdog';
import { resumeMonitor } from '../autonomy/monitor';

// ── Shared thread coordinates ─────────────────────────────────────────────────
// Every entry point (chat, /clear, the optional cron test workflow) uses the
// same memory thread so the agent keeps one conversation per channel.

export const GATEWAY_RESOURCE_ID = 'discord';

export function gatewayThreadId(channelId: string): string {
  return `discord-${channelId}-chat`;
}

// Single Memory instance used only for thread management (/clear).
const memory = new Memory({ storage });

export const EPHEMERAL = 64; // message flag: only visible to the user who triggered

// ── Replying to an interaction ────────────────────────────────────────────────

export interface InteractionReply {
  /** First answer to the interaction. */
  first(content: string): Promise<void>;
  /** A later answer. Never throws: the token may have expired (15 minutes). */
  followup(content: string): Promise<void>;
}

async function safeFollowup(appId: string, token: string, content: string): Promise<void> {
  // Interaction tokens expire after 15 minutes; a long apply can outlive it.
  // The apply workflow posts its own report to the channel either way.
  try {
    await followupMessage(appId, token, { content, flags: EPHEMERAL });
  } catch (err) {
    console.warn('[discord] follow-up failed (token likely expired):', err);
  }
}

/**
 * For an interaction acknowledged with a deferred, private reply (a slash
 * command, or a button on the HTTP route): the first answer fills that reply.
 */
export function deferredReply(appId: string, token: string): InteractionReply {
  return {
    first: async (content) => { await editInteractionResponse(appId, token, { content }); },
    followup: (content) => safeFollowup(appId, token, content),
  };
}

/**
 * For a button acknowledged with a deferred update (the Gateway path): the
 * original response is the message holding the buttons, so never edit it.
 * Every answer is a new private follow-up.
 */
export function updateReply(appId: string, token: string): InteractionReply {
  return {
    first: (content) => safeFollowup(appId, token, content),
    followup: (content) => safeFollowup(appId, token, content),
  };
}

// ── Approval buttons ──────────────────────────────────────────────────────────

export type ApplyAction =
  | { kind: 'one'; runId: string; containerName: string }
  | { kind: 'all'; runId: string };

/** Decode an approval button id: apply_one:{runId}:{containerName} or apply_all:{runId}. */
export function parseApplyCustomId(customId: string): ApplyAction | null {
  if (customId.startsWith('apply_all:')) {
    return { kind: 'all', runId: customId.slice('apply_all:'.length) };
  }
  if (customId.startsWith('apply_one:')) {
    const rest = customId.slice('apply_one:'.length);
    const colonIdx = rest.indexOf(':');
    if (colonIdx < 0) return null;
    return { kind: 'one', runId: rest.slice(0, colonIdx), containerName: rest.slice(colonIdx + 1) };
  }
  return null;
}

export const NOT_AN_APPROVER = "🚫 You're not on the list of people who can approve updates.";

/** Who may click approval buttons and pause agents (DISCORD_APPROVER_IDS). */
export function isApprover(userId: string | undefined): boolean {
  return isApproverId(userId);
}

/**
 * Containers with an apply running from a button click. Guards against double
 * clicks (and Apply All racing a single button) without consuming the pending
 * approval before we know the outcome. Shared by both transports.
 */
const inFlight = new Set<string>();

/**
 * Run the apply workflow for approved containers. Pending approvals are only
 * removed for containers that were updated or can't be applied (skipped);
 * failed or still-updating ones keep their button so the user can retry.
 */
async function applyApproved(mastra: Mastra, reply: InteractionReply, runId: string, names: string[]): Promise<void> {
  const busy = names.filter((n) => inFlight.has(n));
  const todo = names.filter((n) => !inFlight.has(n));
  if (todo.length === 0) {
    await reply.first(
      `⏳ ${busy.map((n) => `**${n}**`).join(', ')} ${busy.length === 1 ? 'is' : 'are'} already being applied.`,
    );
    return;
  }

  for (const n of todo) inFlight.add(n);
  try {
    await reply.first(
      `🔄 Applying ${todo.map((n) => `**${n}**`).join(', ')}... results will be posted in the channel.` +
        (busy.length ? ` (${busy.join(', ')} already in progress.)` : ''),
    );

    let report: ApplyUpdatesReport;
    try {
      const run = await mastra.getWorkflow('dockerApplyUpdatesWorkflow').createRun();
      const result = await run.start({
        inputData: { containers: todo.map((containerName) => ({ containerName })), dryRun: false },
      });
      if (result.status !== 'success') throw new Error(`apply workflow ended with status "${result.status}"`);
      report = (result as { result: ApplyUpdatesReport }).result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await reply.followup(`❌ Apply failed: ${msg}. The approval buttons still work.`);
      return;
    }

    const done = new Set([
      ...report.succeeded.map((c) => c.containerName),
      ...report.skipped.map((c) => c.containerName),
    ]);
    for (const n of todo) if (done.has(n)) removeContainerFromPending(runId, n);

    const kept = todo.filter((n) => !done.has(n));
    if (kept.length > 0) {
      await reply.followup(
        `⚠️ ${kept.map((n) => `**${n}**`).join(', ')} did not finish updating. Its approval button still works if you want to retry.`,
      );
    }
  } finally {
    for (const n of todo) inFlight.delete(n);
  }
}

/** Handle an approval button click from an approver. */
export async function handleApplyAction(mastra: Mastra, reply: InteractionReply, action: ApplyAction): Promise<void> {
  const pending = getPending(action.runId);

  if (action.kind === 'one') {
    const target = pending?.containers.find((c) => c.containerName === action.containerName);
    if (!target) {
      await reply.first(
        `⚠️ **${action.containerName}** is not waiting in this approval any more: it was already applied, ` +
          'a newer check replaced this prompt, or it expired. Run `/docker-check` for a fresh one.',
      );
      return;
    }
    await applyApproved(mastra, reply, action.runId, [target.containerName]);
    return;
  }

  if (!pending || pending.containers.length === 0) {
    await reply.first(
      '⚠️ Nothing is waiting in this approval any more: it was already applied, a newer check ' +
        'replaced it, or it expired. Run `/docker-check` for a fresh one.',
    );
    return;
  }
  await applyApproved(mastra, reply, action.runId, pending.containers.map((c) => c.containerName));
}

// ── Slash commands ────────────────────────────────────────────────────────────

/** /clear: delete the channel's messages and reset the shared memory thread. */
export async function handleClear(reply: InteractionReply, channelId: string): Promise<void> {
  try {
    const deleted = await clearChannelMessages(channelId);
    await memory.deleteThread(gatewayThreadId(channelId));
    await reply.first(`🧹 Cleared ${deleted} message${deleted === 1 ? '' : 's'} and reset agent memory.`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await reply.first(`❌ Clear failed: ${msg}`);
  }
}

export const DOCKER_CHECK_ACK = '🔍 Running Docker update check... results will appear in the channel shortly.';

/**
 * /docker-check: run the deterministic check workflow directly, the same path
 * the daily cron uses. There is no reason to route it through the LLM manager
 * and risk it deciding not to run. The workflow posts its own report.
 */
export async function runDockerCheck(mastra: Mastra): Promise<void> {
  try {
    const run = await mastra.getWorkflow('dockerUpdateCycleWorkflow').createRun();
    await run.start({ inputData: { stateFilter: 'all' } });
  } catch (err) {
    console.error('[discord] docker-check workflow error:', err);
  }
}

/**
 * /agents [action] [agent]: status (anyone), pause / resume (approvers only).
 * Answers straight away from the local state file; no LLM.
 */
export async function handleAgentsCommand(
  options: { name: string; value: unknown }[],
  userId: string | undefined,
): Promise<string> {
  const action = String(options.find((o) => o.name === 'action')?.value ?? 'status');
  const target = String(options.find((o) => o.name === 'agent')?.value ?? 'all');

  if (action === 'status') return renderStatus(readStore());

  if (!isApprover(userId)) return "🚫 You're not on the list of people who can pause or resume agents.";
  const ids: AgentId[] = target === 'all' ? AGENT_IDS : isAgentId(target) ? [target] : [];
  if (ids.length === 0) return `Unknown agent \`${target}\`.`;

  const paused = action === 'pause';
  const notes: string[] = [];
  for (const id of ids) {
    setPaused(id, paused);
    if (!paused && id === WATCHDOG) {
      const n = await resumeWatches();
      if (n > 0) notes.push(`re-armed ${n} watch${n === 1 ? '' : 'es'}`);
    }
    if (!paused && MONITOR_IDS.includes(id)) await resumeMonitor(id);
  }
  refreshPresence();
  const names = ids.map((id) => AGENTS[id].label).join(', ');
  return paused
    ? `⏸ Paused: ${names}. Pending looks are skipped until you resume.`
    : `▶️ Resumed: ${names}${notes.length ? ` (${notes.join(', ')})` : ''}.`;
}
