/**
 * Discord Interactions Route Handler  ( /discord )
 *
 * Registered as a custom Mastra API route. Discord POSTs every slash command
 * and button click here. We verify the Ed25519 signature (required by Discord),
 * then dispatch to the correct handler.
 *
 * Interaction types handled:
 *   1 — PING               (signature verification health check from Discord)
 *   2 — APPLICATION_COMMAND   /docker-check, /clear, /agents
 *   3 — MESSAGE_COMPONENT   apply_one:{runId}:{containerName}
 *                           apply_all:{runId}
 *
 * Discord interactions must be acknowledged within 3 seconds.
 * Long-running work (agent / workflow) runs fire-and-forget in setImmediate.
 *
 * Security:
 *   - Ed25519 signature verified on every request via Web Crypto API (no extra deps)
 *   - Approval buttons are limited to DISCORD_APPROVER_IDS (comma-separated user ids) when set
 *   - DISCORD_PUBLIC_KEY env var holds the app's public key from Discord Developer Portal
 */

import type { Mastra } from '@mastra/core/mastra';
import { getPending, removeContainerFromPending } from '../utils/discord-pending';
import type { ApplyUpdatesReport } from '../mastra/workflows/docker-apply-updates-workflow';
import { editInteractionResponse, followupMessage, clearChannelMessages } from '../utils/discord-bot';
import { gatewayThreadId } from './discord-gateway';
import { Memory } from '@mastra/memory';
import { storage } from '../mastra/storage';
import { AGENT_IDS, AGENTS, isAgentId, type AgentId } from '../autonomy/config';
import { setPaused } from '../autonomy/budget';
import { readStore } from '../autonomy/state';
import { refreshPresence, renderStatus } from '../autonomy/presence';
import { resumeWatches, WATCHDOG } from '../autonomy/watchdog';
import { resumeMonitor } from '../autonomy/monitor';
import { MONITOR_IDS } from '../autonomy/config';

// Single Memory instance used only for thread management in this route
const memory = new Memory({ storage });

// ── Ed25519 signature verification ────────────────────────────────────────────

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(hex.length / 2);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

async function verifyDiscordSignature(
  publicKey: string,
  signature: string,
  timestamp: string,
  body: string,
): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const keyBytes  = hexToBytes(publicKey);
    const sigBytes  = hexToBytes(signature);
    const message   = encoder.encode(timestamp + body);

    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'Ed25519' },
      false,
      ['verify'],
    );

    return await crypto.subtle.verify('Ed25519', cryptoKey, sigBytes, message);
  } catch (err) {
    console.error('[discord-route] signature verification threw:', err);
    return false;
  }
}

// ── Response helpers ──────────────────────────────────────────────────────────

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ── Interaction type constants ────────────────────────────────────────────────

const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
} as const;

const ResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4, // immediate response
  DEFERRED_CHANNEL_MESSAGE: 5,    // ack slash command — reply later via webhook
} as const;

const EPHEMERAL = 64; // message flag — only visible to the user who triggered

// ── Button handlers (fire-and-forget) ────────────────────────────────────────

/**
 * Containers with an apply running from a button click. Guards against double
 * clicks (and Apply All racing a single button) without consuming the pending
 * approval before we know the outcome.
 */
const inFlight = new Set<string>();

/**
 * Who may click approval buttons. DISCORD_APPROVER_IDS is a comma-separated
 * list of Discord user ids. Unset means anyone who can see the channel.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isApprover(interaction: any): boolean {
  const allowed = (process.env.DISCORD_APPROVER_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  const userId: string | undefined = interaction?.member?.user?.id ?? interaction?.user?.id;
  return !!userId && allowed.includes(userId);
}

async function safeFollowup(appId: string, token: string, content: string): Promise<void> {
  // Interaction tokens expire after 15 minutes; a long apply can outlive it.
  // The apply workflow posts its own report to the channel either way.
  try {
    await followupMessage(appId, token, { content, flags: EPHEMERAL });
  } catch (err) {
    console.warn('[discord-route] follow-up failed (token likely expired):', err);
  }
}

/**
 * Run the apply workflow for approved containers. Pending approvals are only
 * removed for containers that were updated or can't be applied (skipped);
 * failed or still-updating ones keep their button so the user can retry.
 */
async function applyApproved(
  mastra: Mastra,
  appId: string,
  token: string,
  runId: string,
  names: string[],
): Promise<void> {
  const busy = names.filter((n) => inFlight.has(n));
  const todo = names.filter((n) => !inFlight.has(n));
  if (todo.length === 0) {
    await editInteractionResponse(appId, token, {
      content: `⏳ ${busy.map((n) => `**${n}**`).join(', ')} ${busy.length === 1 ? 'is' : 'are'} already being applied.`,
    });
    return;
  }

  for (const n of todo) inFlight.add(n);
  try {
    await editInteractionResponse(appId, token, {
      content:
        `🔄 Applying ${todo.map((n) => `**${n}**`).join(', ')}... results will be posted in the channel.` +
        (busy.length ? ` (${busy.join(', ')} already in progress.)` : ''),
    });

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
      await safeFollowup(appId, token, `❌ Apply failed: ${msg}. The approval buttons still work.`);
      return;
    }

    const done = new Set([
      ...report.succeeded.map((c) => c.containerName),
      ...report.skipped.map((c) => c.containerName),
    ]);
    for (const n of todo) if (done.has(n)) removeContainerFromPending(runId, n);

    const kept = todo.filter((n) => !done.has(n));
    if (kept.length > 0) {
      await safeFollowup(
        appId,
        token,
        `⚠️ ${kept.map((n) => `**${n}**`).join(', ')} did not finish updating. Its approval button still works if you want to retry.`,
      );
    }
  } finally {
    for (const n of todo) inFlight.delete(n);
  }
}

async function handleApplyOne(
  mastra: Mastra,
  appId: string,
  token: string,
  runId: string,
  containerName: string,
): Promise<void> {
  const pending = getPending(runId);
  const target = pending?.containers.find((c) => c.containerName === containerName);

  if (!target) {
    await editInteractionResponse(appId, token, {
      content:
        `⚠️ **${containerName}** is not waiting in this approval any more: it was already applied, ` +
        'a newer check replaced this prompt, or it expired. Run `/docker-check` for a fresh one.',
    });
    return;
  }

  await applyApproved(mastra, appId, token, runId, [target.containerName]);
}

async function handleApplyAll(
  mastra: Mastra,
  appId: string,
  token: string,
  runId: string,
): Promise<void> {
  const pending = getPending(runId);

  if (!pending || pending.containers.length === 0) {
    await editInteractionResponse(appId, token, {
      content:
        '⚠️ Nothing is waiting in this approval any more: it was already applied, a newer check ' +
        'replaced it, or it expired. Run `/docker-check` for a fresh one.',
    });
    return;
  }

  await applyApproved(mastra, appId, token, runId, pending.containers.map((c) => c.containerName));
}

async function handleClear(
  appId: string,
  token: string,
  channelId: string,
): Promise<void> {
  try {
    const deleted = await clearChannelMessages(channelId);
    await memory.deleteThread(gatewayThreadId(channelId));
    await editInteractionResponse(appId, token, {
      content: `🧹 Cleared ${deleted} message${deleted === 1 ? '' : 's'} and reset agent memory.`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await editInteractionResponse(appId, token, {
      content: `❌ Clear failed: ${msg}`,
    });
  }
}

async function handleDockerCheck(
  mastra: Mastra,
): Promise<void> {
  try {
    // Run the deterministic check workflow directly — the same path the daily
    // cron uses. "/docker-check" means "run a check now", so there is no reason
    // to route it through the LLM manager and risk it deciding not to run.
    // dockerUpdateCycleWorkflow posts its own Discord report when it finishes.
    const workflow = mastra.getWorkflow('dockerUpdateCycleWorkflow');
    const run = await workflow.createRun();
    await run.start({ inputData: { stateFilter: 'all' } });
  } catch (err) {
    console.error('[discord-route] docker-check workflow error:', err);
  }
}

/**
 * /agents [action] [agent]: status (anyone), pause / resume (approvers only).
 * Answers straight away from the local state file; no LLM.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function handleAgentsCommand(interaction: any): Promise<string> {
  const options: { name: string; value: string }[] = interaction?.data?.options ?? [];
  const action = options.find((o) => o.name === 'action')?.value ?? 'status';
  const target = options.find((o) => o.name === 'agent')?.value ?? 'all';

  if (action === 'status') return renderStatus(readStore());

  if (!isApprover(interaction)) return "🚫 You're not on the list of people who can pause or resume agents.";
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

// ── Route factory ─────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHandler = (c: any) => Promise<Response>;

export function createDiscordRouteHandler(mastra: Mastra): AnyHandler {
  return async (c): Promise<Response> => {
    const publicKey = process.env.DISCORD_PUBLIC_KEY;
    const appId     = process.env.DISCORD_APP_ID;

    if (!publicKey || !appId) {
      console.error('[discord-route] DISCORD_PUBLIC_KEY or DISCORD_APP_ID not set');
      return jsonResponse({ error: 'Server misconfiguration' }, 500);
    }

    // c is a Hono Context — get the raw Fetch API Request from it
     
    const req: Request = c.req.raw as Request;

    // ── Signature verification ──────────────────────────────────────────────
    const signature = req.headers.get('X-Signature-Ed25519') ?? '';
    const timestamp  = req.headers.get('X-Signature-Timestamp') ?? '';
    const body = await req.text();

    const valid = await verifyDiscordSignature(publicKey, signature, timestamp, body);
    if (!valid) {
      console.warn('[discord-route] rejected request with invalid signature');
      return new Response('Invalid request signature', { status: 401 });
    }

    // ── Parse ───────────────────────────────────────────────────────────────
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let interaction: any;
    try {
      interaction = JSON.parse(body) as unknown;
    } catch {
      return new Response('Bad JSON', { status: 400 });
    }

     
    const { type, data, token } = interaction;

    // ── PING ────────────────────────────────────────────────────────────────
    if (type === InteractionType.PING) {
      return jsonResponse({ type: ResponseType.PONG });
    }

    // ── /clear ──────────────────────────────────────────────────────────────
     
    const channelId: string = (interaction.channel_id as string) ?? process.env.DISCORD_CHANNEL_ID ?? '';

    if (type === InteractionType.APPLICATION_COMMAND && data?.name === 'clear') {
      setImmediate(() => {
        handleClear(appId, token as string, channelId).catch(err =>
          console.error('[discord-route] clear error:', err),
        );
      });

      return jsonResponse({
        type: ResponseType.DEFERRED_CHANNEL_MESSAGE,
        data: { flags: EPHEMERAL },
      });
    }

    // ── /agents ─────────────────────────────────────────────────────────────
    if (type === InteractionType.APPLICATION_COMMAND && data?.name === 'agents') {
      let content: string;
      try {
        content = await handleAgentsCommand(interaction);
      } catch (err) {
        content = `❌ ${err instanceof Error ? err.message : String(err)}`;
      }
      return jsonResponse({
        type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
        data: { content: content.slice(0, 2000), flags: EPHEMERAL },
      });
    }

    // ── /docker-check ───────────────────────────────────────────────────────
    if (type === InteractionType.APPLICATION_COMMAND && data?.name === 'docker-check') {
      setImmediate(() => {
        handleDockerCheck(mastra).catch(err =>
          console.error('[discord-route] docker-check error:', err),
        );
      });

      return jsonResponse({
        type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: '🔍 Running Docker update check... results will appear in the channel shortly.',
          flags: EPHEMERAL,
        },
      });
    }

    // ── Button clicks ───────────────────────────────────────────────────────
    if (type === InteractionType.MESSAGE_COMPONENT) {
      const customId: string = (data?.custom_id as string) ?? '';

      if (!isApprover(interaction)) {
        return jsonResponse({
          type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: "🚫 You're not on the list of people who can approve updates.", flags: EPHEMERAL },
        });
      }

      if (customId.startsWith('apply_all:')) {
        const runId = customId.slice('apply_all:'.length);

        setImmediate(() => {
          handleApplyAll(mastra, appId, token as string, runId).catch(err =>
            console.error('[discord-route] apply_all error:', err),
          );
        });

        return jsonResponse({
          type: ResponseType.DEFERRED_CHANNEL_MESSAGE,
          data: { flags: EPHEMERAL },
        });
      }

      if (customId.startsWith('apply_one:')) {
        const rest = customId.slice('apply_one:'.length);
        const colonIdx = rest.indexOf(':');
        const runId = rest.slice(0, colonIdx);
        const containerName = rest.slice(colonIdx + 1);

        setImmediate(() => {
          handleApplyOne(mastra, appId, token as string, runId, containerName).catch(err =>
            console.error('[discord-route] apply_one error:', err),
          );
        });

        return jsonResponse({
          type: ResponseType.DEFERRED_CHANNEL_MESSAGE,
          data: { flags: EPHEMERAL },
        });
      }
    }

    return jsonResponse({ error: 'Unknown interaction type' }, 400);
  };
}
