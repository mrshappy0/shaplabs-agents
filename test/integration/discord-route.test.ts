/**
 * Discord interactions endpoint — real Ed25519 signatures, Mastra stubbed.
 */
import type { Mastra } from '@mastra/core/mastra';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createDiscordRouteHandler } from '../../src/server/discord-route';
import { mockFetch } from '../helpers/fetch-mock';

let keys: CryptoKeyPair;

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  process.env.DISCORD_PUBLIC_KEY = Buffer.from(raw).toString('hex');
});

async function signedRequest(payload: unknown, { tamper = false } = {}) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sig = new Uint8Array(
    await crypto.subtle.sign('Ed25519', keys.privateKey, new TextEncoder().encode(timestamp + body)),
  );
  if (tamper) sig[0] ^= 0xff;
  const raw = new Request('http://localhost/api/discord', {
    method: 'POST',
    headers: {
      'X-Signature-Ed25519': Buffer.from(sig).toString('hex'),
      'X-Signature-Timestamp': timestamp,
    },
    body,
  });
  return { req: { raw } };
}

function fakeMastra() {
  const generate = vi.fn().mockResolvedValue({ text: 'ok' });
  const start = vi.fn().mockResolvedValue({ status: 'success' });
  const mastra = {
    getAgent: vi.fn(() => ({ generate })),
    getWorkflow: vi.fn(() => ({ createRun: vi.fn(async () => ({ start })) })),
  } as unknown as Mastra;
  return { mastra, generate, start };
}

/** Let setImmediate-scheduled background handlers run. */
const flush = () => new Promise((r) => setTimeout(r, 20));

describe('POST /api/discord', () => {
  it('answers PING with PONG when the signature is valid', async () => {
    const handler = createDiscordRouteHandler(fakeMastra().mastra);
    const res = await handler(await signedRequest({ type: 1 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 1 });
  });

  it('rejects a bad signature with 401', async () => {
    const handler = createDiscordRouteHandler(fakeMastra().mastra);
    const res = await handler(await signedRequest({ type: 1 }, { tamper: true }));
    expect(res.status).toBe(401);
  });

  it('returns 500 when the public key is not configured', async () => {
    const saved = process.env.DISCORD_PUBLIC_KEY;
    delete process.env.DISCORD_PUBLIC_KEY;
    try {
      const res = await createDiscordRouteHandler(fakeMastra().mastra)(await signedRequest({ type: 1 }));
      expect(res.status).toBe(500);
    } finally {
      process.env.DISCORD_PUBLIC_KEY = saved;
    }
  });

  it('acks /docker-check immediately and runs the update-cycle workflow in the background', async () => {
    const { mastra, generate, start } = fakeMastra();
    const res = await createDiscordRouteHandler(mastra)(
      await signedRequest({ type: 2, data: { name: 'docker-check' }, token: 'itok' }),
    );
    const body = (await res.json()) as { type: number; data: { flags: number } };
    expect(body.type).toBe(4);
    expect(body.data.flags).toBe(64);

    await flush();
    // Deterministic path: the workflow runs directly, no LLM decision involved.
    expect(mastra.getWorkflow).toHaveBeenCalledWith('dockerUpdateCycleWorkflow');
    expect(start).toHaveBeenCalledWith({ inputData: { stateFilter: 'all' } });
    expect(generate).not.toHaveBeenCalled();
  });

  it('tells the user when an apply_one button refers to an expired run', async () => {
    const calls = mockFetch([{ match: /\/webhooks\/test-app-id\/itok\/messages\/@original$/, respond: () => new Response(null, { status: 200 }) }]);
    const { mastra, start } = fakeMastra();

    const res = await createDiscordRouteHandler(mastra)(
      await signedRequest({ type: 3, data: { custom_id: 'apply_one:gone:radarr' }, token: 'itok' }),
    );
    expect(((await res.json()) as { type: number }).type).toBe(5);

    await flush();
    expect(start).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('PATCH');
    expect(JSON.parse(calls[0].body!).content).toContain('not found');
  });

  it('rejects unknown interaction types with 400', async () => {
    const res = await createDiscordRouteHandler(fakeMastra().mastra)(await signedRequest({ type: 99 }));
    expect(res.status).toBe(400);
  });
});
