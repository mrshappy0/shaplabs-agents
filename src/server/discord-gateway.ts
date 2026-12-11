/**
 * Discord Gateway — real-time message listener
 *
 * Connects to the Discord WebSocket Gateway so the bot can receive messages
 * in the configured channel and respond via the dockerManagerAgent.
 *
 * All triggers (gateway chat, /docker-check, cron) route into the same Docker
 * update flow; the gateway chat path uses the shared memory thread so the
 * conversational agent keeps context across messages.
 *
 * Reliability: this implements the parts of the Gateway protocol that keep a
 * long-lived connection healthy — heartbeat-ACK tracking (to detect zombie
 * connections), session RESUME on reconnect (op 6, so we don't miss the events
 * buffered while we were away), and handling of the server-initiated opcodes
 * op 1 (heartbeat request), op 7 (reconnect) and op 9 (invalid session).
 *
 * Required env vars:
 *   DISCORD_BOT_TOKEN   — Bot token from Discord Developer Portal
 *   DISCORD_CHANNEL_ID  — Channel the bot listens and posts in
 *
 * Required Discord Developer Portal setting (or messages will be empty):
 *   Bot → Privileged Gateway Intents → Message Content Intent  ← must be ON
 *
 * Intents used:
 *   GUILDS           (1 << 0)  =     1
 *   GUILD_MESSAGES   (1 << 9)  =   512
 *   MESSAGE_CONTENT  (1 << 15) = 32768
 */

import type { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { DISCORD_USER_ID_KEY } from '../mastra/tools/agent-chat-tools';
import { postMessage, chunkMessage } from '../utils/discord-bot';
import { CHAT_TIMEOUT, isAgentTimeout } from '../mastra/agents/timeouts';
import { budgetReply } from '../mastra/agents/chat-cost-control';

const INTENTS = 1 | 512 | 32768;

const DEFAULT_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';

// ── Shared thread coordinates ─────────────────────────────────────────────────
// Export so discord-route.ts and docker-cron-workflow.ts can import the same values.

export const GATEWAY_RESOURCE_ID = 'discord';

export function gatewayThreadId(channelId: string): string {
  return `discord-${channelId}-chat`;
}

// ── Message handler ───────────────────────────────────────────────────────────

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

async function handleUserMessage(
  mastra: Mastra,
  channelId: string,
  content: string,
  authorId: string,
): Promise<void> {
  const agent = mastra.getAgent('dockerManagerAgent');

  // The author decides what the chat tools may change (approvers only).
  const requestContext = new RequestContext();
  requestContext.set(DISCORD_USER_ID_KEY, authorId);

  const result = await agent.generate(content, {
    requestContext,
    // One message can ask for several things (three ignores and a note), each
    // a tool call plus the answer. Mastra's default of 5 steps ran out before
    // the answer, so the owner got no reply at all.
    maxSteps: CHAT_MAX_STEPS,
    modelSettings: { timeout: CHAT_TIMEOUT },
    memory: {
      resource: GATEWAY_RESOURCE_ID,
      thread: gatewayThreadId(channelId),
    },
  });

  // A cost limit stopped the turn: say so instead of "ran out of steps".
  const text = budgetReply(result.tripwire) ?? (result.text?.trim() || fallbackReply(result));
  if (!text) return;

  for (const chunk of chunkMessage(text)) {
    await postMessage(channelId, { content: chunk });
  }
}

/** What the owner sees when a chat run throws instead of answering. */
export function chatErrorReply(err: unknown): string {
  if (isAgentTimeout(err)) {
    return 'Sorry, the AI model took too long to answer, so I gave up on that one. Try again in a minute.';
  }
  return 'Sorry, something went wrong while I was working on that, so I have no answer. Try again, and check the logs if it keeps happening.';
}

// ── Gateway connection ────────────────────────────────────────────────────────

export function startDiscordGateway(mastra: Mastra): void {
  const token = process.env.DISCORD_BOT_TOKEN;
  const channelId = process.env.DISCORD_CHANNEL_ID;

  if (!token || !channelId) {
    console.warn(
      '[discord-gateway] DISCORD_BOT_TOKEN or DISCORD_CHANNEL_ID not set — gateway not started',
    );
    return;
  }

  // Fatal close codes — retrying is pointless and could mask a misconfiguration
  // (bad token, invalid intents, etc.).
  const NON_RESUMABLE_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
  // Close codes that invalidate the session: reconnect, but start fresh (no RESUME).
  const SESSION_INVALIDATING_CODES = new Set([4007, 4009]);

  // ── Session state — persists across reconnects so we can RESUME ──
  let sessionId: string | null = null;
  let resumeGatewayUrl: string | null = null;
  let lastSeq: number | null = null;

  function connect(): void {
    // Resume when we have a live session; otherwise a fresh IDENTIFY to the main URL.
    const canResume = sessionId !== null && lastSeq !== null;
    const url = canResume && resumeGatewayUrl ? resumeGatewayUrl : DEFAULT_GATEWAY_URL;
    const ws = new WebSocket(url);

    // Per-connection state.
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let firstBeatTimeout: ReturnType<typeof setTimeout> | null = null;
    let heartbeatAcked = true;
    let reconnectScheduled = false;

    const clearTimers = (): void => {
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      if (firstBeatTimeout) { clearTimeout(firstBeatTimeout); firstBeatTimeout = null; }
    };

    const sendHeartbeat = (): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!heartbeatAcked) {
        // We never got an ACK for the previous heartbeat — the connection is a
        // zombie. Close it (4000 is resumable) so we reconnect and RESUME.
        console.warn('[discord-gateway] heartbeat not ACKed — terminating zombie connection');
        try { ws.close(4000, 'heartbeat ACK timeout'); } catch { /* already closing */ }
        return;
      }
      heartbeatAcked = false;
      ws.send(JSON.stringify({ op: 1, d: lastSeq }));
    };

    ws.addEventListener('open', () => {
      console.log(`[discord-gateway] WebSocket opened (${canResume ? 'resuming session' : 'new session'})`);
    });

    ws.addEventListener('message', async (event) => {
      let payload: { op: number; d?: unknown; t?: string; s?: number | null };
      try {
        // Node 22's built-in WebSocket may deliver event.data as a Blob or BufferSource
        const raw = typeof event.data === 'string'
          ? event.data
          : typeof (event.data as Blob)?.text === 'function'
            ? await (event.data as Blob).text()
            : event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data)
              ? new TextDecoder('utf-8').decode(
                  event.data instanceof ArrayBuffer ? event.data : (event.data as ArrayBufferView),
                )
              : typeof Buffer !== 'undefined' && Buffer.isBuffer(event.data)
                ? event.data.toString('utf8')
                : String(event.data);
        payload = JSON.parse(raw) as typeof payload;
      } catch (err) {
        console.error('[discord-gateway] Failed to parse message:', typeof event.data, err);
        return;
      }

      const { op, d, t, s } = payload;
      if (s != null) lastSeq = s;

      switch (op) {
        // op 10 — HELLO: begin heartbeating (first beat jittered per spec), then
        // RESUME an existing session or IDENTIFY a new one.
        case 10: {
          const { heartbeat_interval } = d as { heartbeat_interval: number };
          heartbeatAcked = true;

          // Discord requires the first heartbeat be delayed by interval * jitter
          // so that many clients don't all beat at the same instant.
          firstBeatTimeout = setTimeout(() => {
            firstBeatTimeout = null;
            if (ws.readyState !== WebSocket.OPEN) return;
            sendHeartbeat();
            heartbeatTimer = setInterval(sendHeartbeat, heartbeat_interval);
          }, heartbeat_interval * Math.random());

          if (canResume && sessionId && lastSeq !== null) {
            ws.send(JSON.stringify({
              op: 6, // RESUME
              d: { token, session_id: sessionId, seq: lastSeq },
            }));
          } else {
            ws.send(JSON.stringify({
              op: 2, // IDENTIFY
              d: {
                token,
                intents: INTENTS,
                properties: {
                  os: 'linux',
                  browser: 'mastra-discord-gateway',
                  device: 'mastra-discord-gateway',
                },
              },
            }));
          }
          return;
        }

        // op 11 — HEARTBEAT ACK: the connection is alive.
        case 11:
          heartbeatAcked = true;
          return;

        // op 1 — server asks us to heartbeat immediately.
        case 1:
          sendHeartbeat();
          return;

        // op 7 — server asks us to reconnect (and RESUME).
        case 7:
          console.warn('[discord-gateway] op 7 RECONNECT requested — reconnecting');
          try { ws.close(4000, 'server requested reconnect'); } catch { /* already closing */ }
          return;

        // op 9 — INVALID SESSION. d === true means it's still resumable.
        case 9: {
          const resumable = d === true;
          console.warn(`[discord-gateway] op 9 INVALID_SESSION (resumable=${resumable})`);
          if (!resumable) {
            sessionId = null;
            resumeGatewayUrl = null;
            lastSeq = null;
          }
          // Spec: wait 1–5s before reconnecting. Close and let the reconnect fire.
          setTimeout(() => {
            try { ws.close(4000, 'invalid session'); } catch { /* already closing */ }
          }, 1000 + Math.random() * 4000);
          return;
        }

        // op 0 — dispatch events.
        case 0: {
          if (t === 'READY') {
            const ready = d as {
              user: { username: string; discriminator: string };
              session_id: string;
              resume_gateway_url: string;
            };
            sessionId = ready.session_id;
            resumeGatewayUrl = ready.resume_gateway_url;
            console.log(`[discord-gateway] Connected as ${ready.user.username}#${ready.user.discriminator}`);
            return;
          }

          if (t === 'RESUMED') {
            console.log('[discord-gateway] session resumed — replayed missed events');
            return;
          }

          if (t === 'MESSAGE_CREATE') {
            const msg = d as {
              channel_id: string;
              author: { id: string; bot?: boolean };
              content?: string;
            };

            // Only handle our configured channel, ignore bots and empty messages
            if (msg.channel_id !== channelId) return;
            if (msg.author.bot) return;
            const text = msg.content?.trim();
            if (!text) return;

            setImmediate(() => {
              handleUserMessage(mastra, channelId, text, msg.author.id).catch(async (err) => {
                console.error('[discord-gateway] handleUserMessage error:', err);
                // A failed run must still answer, or the owner is left waiting.
                await postMessage(channelId, { content: chatErrorReply(err) }).catch((postErr) =>
                  console.error('[discord-gateway] could not post the error reply:', postErr),
                );
              });
            });
          }
          return;
        }
      }
    });

    ws.addEventListener('close', (event) => {
      const code = (event as CloseEvent).code;
      const reason = (event as CloseEvent).reason;
      clearTimers();
      console.log(`[discord-gateway] WebSocket closed: code=${code} reason=${reason}`);

      if (NON_RESUMABLE_CLOSE_CODES.has(code)) {
        console.error(
          `[discord-gateway] WebSocket closed with fatal code ${code} — NOT reconnecting. ` +
          'Check DISCORD_BOT_TOKEN and Gateway Intent settings in the Discord Developer Portal.',
        );
        return;
      }

      if (SESSION_INVALIDATING_CODES.has(code)) {
        // Session can no longer be resumed (invalid seq / session timeout) — start fresh.
        sessionId = null;
        resumeGatewayUrl = null;
        lastSeq = null;
      }

      if (reconnectScheduled) return;
      reconnectScheduled = true;
      const delay = 1000 + Math.random() * 4000; // small backoff + jitter
      console.warn(`[discord-gateway] reconnecting in ${Math.round(delay)}ms`);
      setTimeout(connect, delay);
    });

    ws.addEventListener('error', (err) => {
      // A 'close' event follows and handles reconnection — just log here.
      console.error('[discord-gateway] WebSocket error:', err);
    });
  }

  connect();
}
