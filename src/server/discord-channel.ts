/**
 * Discord through Mastra Channels (Chat SDK + @chat-adapter/discord).
 *
 * Mastra keeps the Discord Gateway connection (discord.js, reconnects on its
 * own) and hands us normalized events. We use it as the transport and keep our
 * own behaviour on top:
 *
 *   - Chat: plain messages in DISCORD_CHANNEL_ID run dockerManagerAgent on the
 *     shared memory thread (resource 'discord', thread 'discord-{channelId}-chat')
 *     with a step budget, and always post a reply. DMs, other channels and
 *     threads under our channel are ignored, as before.
 *   - An @mention of the bot in our channel: the adapter opens a Discord thread
 *     for it before any handler runs, so the reply goes into that thread (same
 *     shared memory). Other @mentions are ignored.
 *   - Slash commands and approval buttons: delivered over the Gateway, which
 *     needs the Discord app to have NO Interactions Endpoint URL (otherwise
 *     Discord POSTs them to that URL and nothing here sees them). The logic
 *     lives in discord-commands.ts. Nothing about Discord is public: the
 *     Gateway is an outbound connection, so no Funnel or open port is needed.
 *
 * We do not call Mastra's default message handler: it would give the channel a
 * new random memory thread and post nothing when the agent runs out of steps.
 * Any other action id goes to Mastra's default action handler (built-in tool
 * approval and Continue buttons).
 *
 * Required env vars: DISCORD_BOT_TOKEN, DISCORD_APP_ID, DISCORD_PUBLIC_KEY
 * (the adapter refuses to start without it), DISCORD_CHANNEL_ID.
 * Set DISCORD_GATEWAY=off to run without Discord (tests, Studio-only runs).
 *
 * Required Discord Developer Portal setting (or messages will be empty):
 *   Bot → Privileged Gateway Intents → Message Content Intent  ← must be ON
 */

import type { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { toChatLogger } from '@mastra/core/channels';
import { PinoLogger } from '@mastra/loggers';
import { budgetReply } from '../mastra/agents/chat-cost-control';
import type {
  ActionChannelHandler,
  ChannelConfig,
  ChannelHandler,
  SlashCommandChannelHandler,
} from '@mastra/core/channels';
import { createDiscordAdapter, DiscordInteractionResponseFlag, type DiscordAdapter } from '@chat-adapter/discord';
import { DISCORD_USER_ID_KEY } from '../mastra/tools/agent-chat-tools';
import { chunkMessage } from '../utils/discord-bot';
import { isPermanentLlmError, recordLlmFailure } from '../autonomy/llm-health';
import { bareModel, MODELS_IN_USE, STRONG_MODEL } from '../autonomy/models';
import { CHAT_TIMEOUT, isAgentTimeout } from '../mastra/agents/timeouts';
import {
  DOCKER_CHECK_ACK,
  GATEWAY_RESOURCE_ID,
  NOT_AN_APPROVER,
  deferredReply,
  gatewayThreadId,
  handleAgentsCommand,
  handleApplyAction,
  handleClear,
  isApprover,
  parseApplyCustomId,
  runDockerCheck,
  updateReply,
} from './discord-commands';

type Thread = Parameters<ChannelHandler>[0];
type Message = Parameters<ChannelHandler>[1];

// ── Chat ──────────────────────────────────────────────────────────────────────

export const CHAT_MAX_STEPS = 12;

type ToolResultLike = { payload?: { toolName?: string; result?: unknown; isError?: boolean } };

/**
 * When the agent stopped without writing an answer (out of steps), say what
 * its tools did, so a request never ends in silence.
 */
export function fallbackReply(result: { toolResults?: ToolResultLike[]; steps?: Array<{ toolResults?: ToolResultLike[] }> }): string {
  const all = result.steps?.length ? result.steps.flatMap((s) => s.toolResults ?? []) : (result.toolResults ?? []);
  const lines = all.map(({ payload }) => {
    const r = payload?.result as { message?: unknown; text?: unknown } | undefined;
    const said = typeof r?.message === 'string' ? r.message : typeof r?.text === 'string' ? r.text.split('\n')[0] : payload?.isError ? 'failed' : 'done';
    return `• ${payload?.toolName ?? 'tool'}: ${said}`;
  });
  return lines.length
    ? `I ran out of steps before I could answer. What I did:\n${lines.join('\n')}`
    : "Sorry, I couldn't come up with an answer to that. Try asking again, one thing at a time.";
}

/** Chat SDK Discord thread ids are `discord:{guildId}:{channelId}[:{discordThreadId}]`. */
export function parseDiscordThreadId(threadId: string): { channelId: string; discordThreadId?: string } | null {
  const parts = threadId.split(':');
  if (parts.length < 3 || parts[0] !== 'discord') return null;
  return { channelId: parts[2], discordThreadId: parts[3] };
}

/**
 * Run the manager agent on the shared memory thread and post its answer in
 * `thread`. The author decides what the chat tools may change (approvers only).
 */
export async function answerInThread(
  mastra: Mastra,
  channelId: string,
  thread: Thread,
  message: Message,
  skipped: readonly Message[] = [],
): Promise<void> {
  // Messages sent while the agent was still answering are queued, then handed
  // over together with the latest one (see `concurrency` below).
  const text = [...skipped, message].map((m) => m.text?.trim()).filter(Boolean).join('\n\n');
  if (!text) return;

  await thread.startTyping().catch(() => { /* typing is cosmetic */ });

  const requestContext = new RequestContext();
  requestContext.set(DISCORD_USER_ID_KEY, message.author.userId);

  const result = await mastra.getAgent('dockerManagerAgent').generate(text, {
    requestContext,
    // One message can ask for several things (three ignores and a note), each
    // a tool call plus the answer. Mastra's default of 5 steps ran out before
    // the answer, so the owner got no reply at all.
    maxSteps: CHAT_MAX_STEPS,
    modelSettings: { timeout: CHAT_TIMEOUT },
    memory: { resource: GATEWAY_RESOURCE_ID, thread: gatewayThreadId(channelId) },
  });

  // A cost limit stopped the turn: say so instead of "ran out of steps".
  const reply = budgetReply(result.tripwire) ?? (result.text?.trim() || fallbackReply(result));
  // `raw`: post exactly what the agent wrote; Discord renders the markdown.
  for (const chunk of chunkMessage(reply)) await thread.post({ raw: chunk });
}

/** What the owner sees when a chat run throws instead of answering. */
export function chatErrorReply(err: unknown): string {
  if (isAgentTimeout(err)) {
    return 'Sorry, the AI model took too long to answer, so I gave up on that one. Try again in a minute.';
  }
  return 'Sorry, something went wrong while I was working on that, so I have no answer. Try again, and check the logs if it keeps happening.';
}

function chatHandler(kind: 'message' | 'mention'): ChannelHandler {
  return async (thread, message, _defaultHandler, ctx) => {
    const channelId = process.env.DISCORD_CHANNEL_ID;
    const where = parseDiscordThreadId(thread.id);
    if (!ctx.mastra || !channelId || thread.isDM || !where || where.channelId !== channelId) return;
    if (message.author.isBot || message.author.isMe) return;
    // Plain messages: top level of our channel only (as before). Mentions: the
    // adapter has just opened a Discord thread for the reply.
    if (kind === 'message' && where.discordThreadId) return;
    try {
      await answerInThread(ctx.mastra, channelId, thread, message, ctx.skipped);
    } catch (err) {
      // A failed run must still answer, or the owner is left waiting.
      console.error('[discord-channel] chat error:', err);
      // Other errors may not be the LLM's fault, and the reply below already shows them.
      const error = err instanceof Error ? err.message : String(err);
      if (isPermanentLlmError(error)) {
        await recordLlmFailure(MODELS_IN_USE.find((m) => error.includes(bareModel(m))) ?? STRONG_MODEL, err);
      }
      await thread.post(chatErrorReply(err)).catch((postErr) =>
        console.error('[discord-channel] could not post the error reply:', postErr),
      );
    }
  };
}

// ── Slash commands and buttons (Gateway interactions) ─────────────────────────

/** The interaction fields we use from `event.raw` (normalized by the adapter). */
type RawInteraction = {
  token?: string;
  channel_id?: string;
  data?: { options?: { name: string; value: unknown }[] };
};

export const onSlashCommand: SlashCommandChannelHandler = async (event, _defaultHandler, ctx) => {
  const appId = process.env.DISCORD_APP_ID;
  const raw = event.raw as RawInteraction;
  // Never fall through to the default handler: it would send any command to the LLM.
  if (!appId || !raw?.token || !ctx.mastra) return;
  const reply = deferredReply(appId, raw.token);
  const channelId = raw.channel_id ?? process.env.DISCORD_CHANNEL_ID ?? '';

  try {
    switch (event.command) {
      case '/docker-check':
        await reply.first(DOCKER_CHECK_ACK);
        await runDockerCheck(ctx.mastra);
        return;
      case '/clear':
        await handleClear(reply, channelId);
        return;
      case '/agents':
        await reply.first((await handleAgentsCommand(raw.data?.options ?? [], event.user.userId)).slice(0, 2000));
        return;
      default:
        await reply.first(`Unknown command \`${event.command}\`.`);
    }
  } catch (err) {
    // Caught here so the command text never lands in an error log record.
    console.error('[discord-channel] slash command failed:', event.command, err instanceof Error ? err.message : err);
    await reply.followup(`❌ ${err instanceof Error ? err.message : String(err)}`);
  }
};

export const onAction: ActionChannelHandler = async (event, defaultHandler, ctx) => {
  const action = parseApplyCustomId(event.actionId);
  if (!action) return defaultHandler();

  const appId = process.env.DISCORD_APP_ID;
  const token = (event.raw as RawInteraction)?.token;
  if (!appId || !token || !ctx.mastra) return;
  // The adapter acknowledged the click with a deferred update, so every
  // answer is a private follow-up; the approval message itself is untouched.
  const reply = updateReply(appId, token);

  if (!isApprover(event.user.userId)) {
    await reply.first(NOT_AN_APPROVER);
    return;
  }
  await handleApplyAction(ctx.mastra, reply, action);
};

// ── Hardening the adapter ─────────────────────────────────────────────────────

type HardenableAdapter = Pick<DiscordAdapter, 'handleWebhook' | 'startGatewayListener'>;

/** A Gateway session shorter than this counts as a failed connect. */
export const GATEWAY_MIN_HEALTHY_MS = 60_000;
export const GATEWAY_MAX_BACKOFF_MS = 15 * 60_000;

/**
 * Two changes to the adapter instance; nothing else about it changes.
 *
 * 1. Webhook: Mastra registers POST /api/agents/<agent>/channels/discord/webhook
 *    without auth, and user middleware can't block it (framework-public routes
 *    skip it). The adapter accepts Ed25519-signed interactions there, and also
 *    "forwarded Gateway events" from anyone who sends the BOT TOKEN in a header:
 *    that would let a leaked token forge a message from an approver and apply
 *    updates. We use neither (the Gateway runs in-process; interactions come
 *    over the Gateway), so it always answers 404.
 *
 * 2. Gateway backoff: Mastra restarts a Gateway session as soon as it ends. With
 *    a bad or revoked token every session ends at once, so it would retry
 *    login several times a second and risk Discord rate-limiting or banning
 *    the server's IP. Sessions that end within a minute delay the restart,
 *    doubling from `baseDelayMs` up to 15 minutes; a healthy session resets it.
 */
export function hardenDiscordAdapter<T extends HardenableAdapter>(
  adapter: T,
  { baseDelayMs = 5_000, now = Date.now, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = {},
): T {
  adapter.handleWebhook = async () => new Response('Not found', { status: 404 });

  const start = adapter.startGatewayListener.bind(adapter);
  let failures = 0;
  adapter.startGatewayListener = (options, durationMs, abortSignal, webhookUrl) => {
    const startedAt = now();
    const waitUntil = options.waitUntil;
    return start(
      {
        ...options,
        waitUntil: waitUntil
          ? (session) =>
              waitUntil(
                session.finally(async () => {
                  if (now() - startedAt >= GATEWAY_MIN_HEALTHY_MS) {
                    failures = 0;
                    return;
                  }
                  failures += 1;
                  const delay = Math.min(baseDelayMs * 2 ** (failures - 1), GATEWAY_MAX_BACKOFF_MS);
                  console.error(
                    `[discord-channel] Gateway session ended after ${now() - startedAt}ms (${failures} in a row); ` +
                      `reconnecting in ${Math.round(delay / 1000)}s. Check DISCORD_BOT_TOKEN and the Message Content Intent.`,
                  );
                  await sleep(delay);
                })
              )
          : undefined,
      },
      durationMs,
      abortSignal,
      webhookUrl,
    );
  };
  return adapter;
}

// ── Config ────────────────────────────────────────────────────────────────────

/**
 * Channels config for dockerManagerAgent, or undefined when Discord is not
 * configured (or DISCORD_GATEWAY=off), so the app still starts without it.
 */
export function createDiscordChannels(): ChannelConfig | undefined {
  const { DISCORD_BOT_TOKEN, DISCORD_APP_ID, DISCORD_PUBLIC_KEY, DISCORD_CHANNEL_ID, DISCORD_GATEWAY } = process.env;
  if (DISCORD_GATEWAY === 'off') return undefined;
  if (!DISCORD_BOT_TOKEN || !DISCORD_APP_ID || !DISCORD_PUBLIC_KEY || !DISCORD_CHANNEL_ID) {
    console.warn(
      '[discord-channel] DISCORD_BOT_TOKEN, DISCORD_APP_ID, DISCORD_PUBLIC_KEY or DISCORD_CHANNEL_ID not set — Discord not started',
    );
    return undefined;
  }

  return {
    adapters: {
      discord: {
        adapter: hardenDiscordAdapter(createDiscordAdapter({
          botToken: DISCORD_BOT_TOKEN,
          applicationId: DISCORD_APP_ID,
          publicKey: DISCORD_PUBLIC_KEY,
          // Every slash command answers privately, as before.
          interactionFlags: () => DiscordInteractionResponseFlag.Ephemeral,
          // The adapter logs the first 100 characters of every message at
          // info; keep chat text out of the logs.
          logger: toChatLogger(new PinoLogger({ name: 'Mastra', level: 'info' }), { component: 'discord', minLevel: 'warn' }),
        })),
        toolDisplay: 'hidden',
      },
    },
    handlers: {
      onDirectMessage: false,
      onSubscribedMessage: false,
      onMessage: chatHandler('message'),
      onMention: chatHandler('mention'),
      onSlashCommand,
      onAction,
    },
    threadContext: { maxMessages: 0, addSystemMessage: false },
    // Chat SDK's default drops a message that arrives while the previous one
    // is still being answered. Queue it instead: it is answered next.
    chatOptions: { concurrency: { strategy: 'queue', maxQueueSize: 20 } },
  };
}
