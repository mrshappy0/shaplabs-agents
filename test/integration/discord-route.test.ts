/**
 * Discord interactions endpoint — real Ed25519 signatures, Mastra stubbed.
 */
import type { Mastra } from '@mastra/core/mastra';
import { existsSync, rmSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPending, savePending } from '../../src/utils/discord-pending';
import { createDiscordRouteHandler } from '../../src/server/discord-route';
import { json, mockFetch } from '../helpers/fetch-mock';
import { agentStatePath, readStore } from '../../src/autonomy/state';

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
  const raw = new Request('http://localhost/discord', {
    method: 'POST',
    headers: {
      'X-Signature-Ed25519': Buffer.from(sig).toString('hex'),
      'X-Signature-Timestamp': timestamp,
    },
    body,
  });
  return { req: { raw } };
}

const applyReport = (succeeded: string[], failed: string[] = []) => ({
  status: 'success',
  result: {
    succeeded: succeeded.map((containerName) => ({ containerName, success: true, message: 'ok' })),
    failed: failed.map((containerName) => ({ containerName, success: false, message: 'still on old image' })),
    skipped: [],
  },
});

function fakeMastra(startImpl?: () => Promise<unknown>) {
  const generate = vi.fn().mockResolvedValue({ text: 'ok' });
  const start = startImpl ? vi.fn(startImpl) : vi.fn().mockResolvedValue(applyReport([]));
  const mastra = {
    getAgent: vi.fn(() => ({ generate })),
    getWorkflow: vi.fn(() => ({ createRun: vi.fn(async () => ({ start })) })),
  } as unknown as Mastra;
  return { mastra, generate, start };
}

/** Let setImmediate-scheduled background handlers run. */
const flush = () => new Promise((r) => setTimeout(r, 20));

describe('POST /discord', () => {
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
    expect(JSON.parse(calls[0].body!).content).toContain('not waiting in this approval any more');
  });

  it('answers /agents status straight away, privately, from the local state', async () => {
    const res = await createDiscordRouteHandler(fakeMastra().mastra)(
      await signedRequest({ type: 2, data: { name: 'agents' }, token: 'itok' }),
    );
    const body = (await res.json()) as { type: number; data: { content: string; flags: number } };
    expect(body.type).toBe(4);
    expect(body.data.flags).toBe(64);
    expect(body.data.content).toMatch(/Post-update watchdog/);
    expect(body.data.content).toMatch(/Today: ~\$0\.000 of \$1\.00/);
  });

  it('only lets approvers pause agents', async () => {
    process.env.DISCORD_APPROVER_IDS = 'u-approver';
    try {
      const handler = createDiscordRouteHandler(fakeMastra().mastra);
      const pause = (user: string) =>
        signedRequest({
          type: 2,
          data: { name: 'agents', options: [{ name: 'action', value: 'pause' }] },
          member: { user: { id: user } },
          token: 'itok',
        });

      const denied = (await (await handler(await pause('u-stranger'))).json()) as { data: { content: string } };
      expect(denied.data.content).toContain('not on the list');
      expect(readStore().agents['post-update-watchdog']?.paused ?? false).toBe(false);

      const ok = (await (await handler(await pause('u-approver'))).json()) as { data: { content: string } };
      expect(ok.data.content).toMatch(/Paused: Post-update watchdog/);
      expect(readStore().agents['post-update-watchdog']?.paused).toBe(true);
    } finally {
      delete process.env.DISCORD_APPROVER_IDS;
      rmSync(agentStatePath(), { force: true });
    }
  });

  it('rejects unknown interaction types with 400', async () => {
    const res = await createDiscordRouteHandler(fakeMastra().mastra)(await signedRequest({ type: 99 }));
    expect(res.status).toBe(400);
  });
});

describe('approval buttons', () => {
  const storePath = process.env.DISCORD_PENDING_PATH!;
  const pendingItem = (name: string) => ({ containerName: name, currentVersion: '1', latestVersion: '2', warnings: [] });
  const discordRoutes = () =>
    mockFetch([
      { match: /\/webhooks\/test-app-id\/itok\/messages\/@original$/, respond: () => new Response(null, { status: 200 }) },
      { match: /\/webhooks\/test-app-id\/itok/, respond: () => json({ id: 'f1' }) },
    ]);
  const click = (customId: string, userId = 'u-approver') =>
    signedRequest({ type: 3, data: { custom_id: customId }, token: 'itok', member: { user: { id: userId } } });

  beforeEach(() => {
    if (existsSync(storePath)) rmSync(storePath);
  });
  afterEach(() => {
    delete process.env.DISCORD_APPROVER_IDS;
  });

  it('refuses clicks from users not in DISCORD_APPROVER_IDS', async () => {
    process.env.DISCORD_APPROVER_IDS = 'u-approver, u-other';
    savePending('run1', 'test-channel', [pendingItem('radarr')]);
    const { mastra, start } = fakeMastra();

    const res = await createDiscordRouteHandler(mastra)(await click('apply_one:run1:radarr', 'u-stranger'));
    const body = (await res.json()) as { type: number; data: { content: string; flags: number } };

    expect(body.type).toBe(4);
    expect(body.data.flags).toBe(64);
    expect(body.data.content).toContain('not on the list');
    await flush();
    expect(start).not.toHaveBeenCalled();
    expect(getPending('run1')?.containers).toHaveLength(1);
  });

  it('lets a listed approver apply, and clears the approval once the update succeeded', async () => {
    process.env.DISCORD_APPROVER_IDS = 'u-approver';
    discordRoutes();
    savePending('run1', 'test-channel', [pendingItem('radarr'), pendingItem('sonarr')]);
    const { mastra, start } = fakeMastra(async () => applyReport(['radarr']));

    await createDiscordRouteHandler(mastra)(await click('apply_one:run1:radarr'));
    await flush();

    expect(start).toHaveBeenCalledWith({ inputData: { containers: [{ containerName: 'radarr' }], dryRun: false } });
    expect(getPending('run1')?.containers.map((c) => c.containerName)).toEqual(['sonarr']);
  });

  it('keeps the approval when the update failed, so the button can be retried', async () => {
    const calls = discordRoutes();
    savePending('run1', 'test-channel', [pendingItem('radarr')]);
    const { mastra } = fakeMastra(async () => applyReport([], ['radarr']));

    await createDiscordRouteHandler(mastra)(await click('apply_one:run1:radarr'));
    await flush();

    expect(getPending('run1')?.containers.map((c) => c.containerName)).toEqual(['radarr']);
    const followup = calls.find((c) => c.method === 'POST');
    expect(JSON.parse(followup!.body!).content).toContain('still works');
  });

  it('ignores a second click while the first apply is still running', async () => {
    const calls = discordRoutes();
    savePending('run1', 'test-channel', [pendingItem('radarr')]);
    let finish!: (v: unknown) => void;
    const { mastra, start } = fakeMastra(() => new Promise((r) => (finish = r)));
    const handler = createDiscordRouteHandler(mastra);

    await handler(await click('apply_one:run1:radarr'));
    await flush();
    await handler(await click('apply_all:run1'));
    await flush();

    expect(start).toHaveBeenCalledTimes(1);
    const edits = calls.filter((c) => c.method === 'PATCH').map((c) => JSON.parse(c.body!).content as string);
    expect(edits.at(-1)).toContain('already being applied');

    finish(applyReport(['radarr']));
    await flush();
    expect(getPending('run1')).toBeNull();
  });
});
