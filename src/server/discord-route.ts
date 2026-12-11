/**
 * Discord Interactions Route Handler  ( /discord )  — legacy HTTP transport
 *
 * Discord delivers slash commands and button clicks EITHER to an Interactions
 * Endpoint URL (this route, exposed through Tailscale Funnel) OR, when the
 * Discord app has no such URL, over the Gateway to Mastra Channels
 * (discord-channel.ts). Both transports run the same logic in
 * discord-commands.ts. This route stays until the Interactions Endpoint URL is
 * cleared in the Discord portal for every bot; see docs/setup.md.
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
import {
  DOCKER_CHECK_ACK,
  EPHEMERAL,
  NOT_AN_APPROVER,
  deferredReply,
  handleAgentsCommand,
  handleApplyAction,
  handleClear,
  isApprover,
  parseApplyCustomId,
  runDockerCheck,
} from './discord-commands';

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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function interactionUserId(interaction: any): string | undefined {
  return interaction?.member?.user?.id ?? interaction?.user?.id;
}

/** Run background work after the response is sent, logging any error. */
function later(label: string, work: () => Promise<void>): void {
  setImmediate(() => {
    work().catch((err) => console.error(`[discord-route] ${label} error:`, err));
  });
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

    const { type, data } = interaction;
    const token = interaction.token as string;

    if (type === InteractionType.PING) {
      return jsonResponse({ type: ResponseType.PONG });
    }

    const channelId: string = (interaction.channel_id as string) ?? process.env.DISCORD_CHANNEL_ID ?? '';

    // ── Slash commands ──────────────────────────────────────────────────────
    if (type === InteractionType.APPLICATION_COMMAND && data?.name === 'clear') {
      later('clear', () => handleClear(deferredReply(appId, token), channelId));
      return jsonResponse({ type: ResponseType.DEFERRED_CHANNEL_MESSAGE, data: { flags: EPHEMERAL } });
    }

    if (type === InteractionType.APPLICATION_COMMAND && data?.name === 'agents') {
      let content: string;
      try {
        content = await handleAgentsCommand(data?.options ?? [], interactionUserId(interaction));
      } catch (err) {
        content = `❌ ${err instanceof Error ? err.message : String(err)}`;
      }
      return jsonResponse({
        type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
        data: { content: content.slice(0, 2000), flags: EPHEMERAL },
      });
    }

    if (type === InteractionType.APPLICATION_COMMAND && data?.name === 'docker-check') {
      later('docker-check', () => runDockerCheck(mastra));
      return jsonResponse({
        type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
        data: { content: DOCKER_CHECK_ACK, flags: EPHEMERAL },
      });
    }

    // ── Button clicks ───────────────────────────────────────────────────────
    if (type === InteractionType.MESSAGE_COMPONENT) {
      if (!isApprover(interactionUserId(interaction))) {
        return jsonResponse({
          type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: NOT_AN_APPROVER, flags: EPHEMERAL },
        });
      }

      const action = parseApplyCustomId((data?.custom_id as string) ?? '');
      if (action) {
        later('apply', () => handleApplyAction(mastra, deferredReply(appId, token), action));
        return jsonResponse({ type: ResponseType.DEFERRED_CHANNEL_MESSAGE, data: { flags: EPHEMERAL } });
      }
    }

    return jsonResponse({ error: 'Unknown interaction type' }, 400);
  };
}
