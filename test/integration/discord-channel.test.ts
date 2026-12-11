/**
 * Discord through Mastra Channels: our handlers with Chat SDK-shaped events,
 * the real command logic and pending store, HTTP mocked, Mastra stubbed.
 * (The Gateway connection itself is Mastra's and is not opened in tests.)
 */
import type { Mastra } from '@mastra/core/mastra';
import type { ChannelHandlerContext } from '@mastra/core/channels';
import { RequestContext } from '@mastra/core/request-context';
import { existsSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GATEWAY_MAX_BACKOFF_MS,
  GATEWAY_MIN_HEALTHY_MS,
  createDiscordChannels,
  hardenDiscordAdapter,
  onAction,
  onSlashCommand,
  parseDiscordThreadId,
} from '../../src/server/discord-channel';
import { DISCORD_USER_ID_KEY } from '../../src/mastra/tools/agent-chat-tools';
import { getPending, savePending } from '../../src/utils/discord-pending';
import { json, mockFetch } from '../helpers/fetch-mock';
import { agentStatePath, readStore } from '../../src/autonomy/state';

const CHANNEL = 'test-channel';
const flush = () => new Promise((r) => setTimeout(r, 20));

function fakeMastra(opts: { text?: string; start?: () => Promise<unknown> } = {}) {
  const generate = vi.fn().mockResolvedValue({ text: opts.text ?? 'Hello from the agent' });
  const start = vi.fn(opts.start ?? (async () => ({ status: 'success', result: { succeeded: [], failed: [], skipped: [] } })));
  const mastra = {
    getAgent: vi.fn(() => ({ generate })),
    getWorkflow: vi.fn(() => ({ createRun: vi.fn(async () => ({ start })) })),
  } as unknown as Mastra;
  return { mastra, generate, start };
}

const ctxFor = (mastra: Mastra, skipped: unknown[] = []) =>
  ({ mastra, requestContext: new RequestContext(), signalMetadata: {}, skipped }) as unknown as ChannelHandlerContext;

function fakeThread(id: string, isDM = false) {
  const posts: unknown[] = [];
  return {
    thread: {
      id,
      isDM,
      post: vi.fn(async (m: unknown) => { posts.push(m); return {}; }),
      startTyping: vi.fn(async () => {}),
    },
    posts,
  };
}

const msg = (text: string, userId = 'u-owner', isBot = false) => ({
  text,
  author: { userId, userName: 'owner', fullName: 'Owner', isBot, isMe: false },
});

type ChatHandlerArgs = [thread: unknown, message: unknown, defaultHandler: unknown, ctx: ChannelHandlerContext];

/** Call a configured chat handler with test doubles, as Mastra would. */
function call(handler: unknown, ...args: ChatHandlerArgs): Promise<void> {
  if (typeof handler !== 'function') throw new Error('handler not configured');
  return (handler as (...a: ChatHandlerArgs) => Promise<void>)(...args);
}

/** The configured handlers, as Mastra would call them. */
function handlers() {
  process.env.DISCORD_GATEWAY = 'on';
  process.env.DISCORD_PUBLIC_KEY = 'a'.repeat(64);
  try {
    const config = createDiscordChannels();
    if (!config?.handlers) throw new Error('no channel config');
    return config.handlers;
  } finally {
    process.env.DISCORD_GATEWAY = 'off';
    delete process.env.DISCORD_PUBLIC_KEY;
  }
}

describe('createDiscordChannels', () => {
  it('is off when DISCORD_GATEWAY=off (tests never open a Gateway)', () => {
    expect(createDiscordChannels()).toBeUndefined();
  });

  it('answers only our channel: no DMs, no subscribed threads, queued not dropped', () => {
    process.env.DISCORD_GATEWAY = 'on';
    process.env.DISCORD_PUBLIC_KEY = 'a'.repeat(64);
    try {
      const config = createDiscordChannels()!;
      expect(config.handlers?.onDirectMessage).toBe(false);
      expect(config.handlers?.onSubscribedMessage).toBe(false);
      expect(typeof config.handlers?.onMessage).toBe('function');
      expect(config.chatOptions?.concurrency).toMatchObject({ strategy: 'queue' });
    } finally {
      process.env.DISCORD_GATEWAY = 'off';
      delete process.env.DISCORD_PUBLIC_KEY;
    }
  });

  it('is not started without a public key', () => {
    process.env.DISCORD_GATEWAY = 'on';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(createDiscordChannels()).toBeUndefined();
    } finally {
      process.env.DISCORD_GATEWAY = 'off';
      warn.mockRestore();
    }
  });
});

describe('parseDiscordThreadId', () => {
  it('reads channel and Discord thread from a Chat SDK thread id', () => {
    expect(parseDiscordThreadId('discord:g1:c1')).toEqual({ channelId: 'c1', discordThreadId: undefined });
    expect(parseDiscordThreadId('discord:g1:c1:t9')).toEqual({ channelId: 'c1', discordThreadId: 't9' });
    expect(parseDiscordThreadId('slack:C1')).toBeNull();
  });
});

describe('chat messages', () => {
  it('runs the manager agent on the shared thread, as the author, and posts the answer', async () => {
    const { onMessage } = handlers();
    const { mastra, generate } = fakeMastra();
    const { thread, posts } = fakeThread(`discord:g1:${CHANNEL}`);
    const defaultHandler = vi.fn();

    await call(onMessage, thread, msg('anything to update?'), defaultHandler, ctxFor(mastra));

    expect(defaultHandler).not.toHaveBeenCalled();
    const [text, options] = generate.mock.calls[0];
    expect(text).toBe('anything to update?');
    expect(options.memory).toEqual({ resource: 'discord', thread: `discord-${CHANNEL}-chat` });
    expect(options.maxSteps).toBe(12);
    expect(options.modelSettings.timeout.stepMs).toBeGreaterThan(0);
    expect(options.requestContext.get(DISCORD_USER_ID_KEY)).toBe('u-owner');
    expect(posts).toEqual([{ raw: 'Hello from the agent' }]);
  });

  it('hands queued messages over together with the latest one', async () => {
    const { onMessage } = handlers();
    const { mastra, generate } = fakeMastra();
    const { thread } = fakeThread(`discord:g1:${CHANNEL}`);

    await call(onMessage, thread, msg('and sonarr'), vi.fn(), ctxFor(mastra, [msg('ignore radarr')]));

    expect(generate.mock.calls[0][0]).toBe('ignore radarr\n\nand sonarr');
  });

  it('never ends in silence when the agent wrote no answer', async () => {
    const { onMessage } = handlers();
    const { mastra } = fakeMastra({ text: '' });
    const { thread, posts } = fakeThread(`discord:g1:${CHANNEL}`);

    await call(onMessage, thread, msg('hi'), vi.fn(), ctxFor(mastra));

    expect(posts).toHaveLength(1);
    expect((posts[0] as { raw: string }).raw).toMatch(/couldn't come up with an answer/);
  });

  it('splits long answers at the Discord message limit', async () => {
    const { onMessage } = handlers();
    const { mastra } = fakeMastra({ text: 'x'.repeat(4500) });
    const { thread, posts } = fakeThread(`discord:g1:${CHANNEL}`);

    await call(onMessage, thread, msg('long'), vi.fn(), ctxFor(mastra));

    expect(posts.length).toBe(3);
    for (const p of posts) expect((p as { raw: string }).raw.length).toBeLessThanOrEqual(2000);
  });

  it.each([
    ['another channel', 'discord:g1:other-channel', false, false],
    ['a DM', 'discord:@me:dm1', true, false],
    ['a thread under our channel', `discord:g1:${CHANNEL}:t1`, false, false],
    ['a bot', `discord:g1:${CHANNEL}`, false, true],
  ])('ignores plain messages from %s', async (_label, id, isDM, isBot) => {
    const { onMessage } = handlers();
    const { mastra, generate } = fakeMastra();
    const { thread, posts } = fakeThread(id, isDM);

    await call(onMessage, thread, msg('hi', 'u1', isBot), vi.fn(), ctxFor(mastra));

    expect(generate).not.toHaveBeenCalled();
    expect(posts).toHaveLength(0);
  });

  it('answers an @mention in our channel in the Discord thread the adapter opened, with shared memory', async () => {
    const { onMention } = handlers();
    const { mastra, generate } = fakeMastra();
    const { thread, posts } = fakeThread(`discord:g1:${CHANNEL}:t1`);

    await call(onMention, thread, msg('@bot status?'), vi.fn(), ctxFor(mastra));

    expect(generate.mock.calls[0][1].memory.thread).toBe(`discord-${CHANNEL}-chat`);
    expect(posts).toHaveLength(1);
  });

  it('ignores @mentions in other channels', async () => {
    const { onMention } = handlers();
    const { mastra, generate } = fakeMastra();
    const { thread } = fakeThread('discord:g1:other:t1');

    await call(onMention, thread, msg('@bot hi'), vi.fn(), ctxFor(mastra));

    expect(generate).not.toHaveBeenCalled();
  });

  it('says a cost limit stopped the message instead of "ran out of steps"', async () => {
    const { onMessage } = handlers();
    const { mastra, generate } = fakeMastra();
    generate.mockResolvedValueOnce({
      text: '',
      tripwire: { processorId: 'token-cost-control', reason: 'chat daily cost limit', metadata: { scope: 'resource', maxCost: 2, usage: { estimatedCost: 2.1 } } },
    });
    const { thread, posts } = fakeThread(`discord:g1:${CHANNEL}`);

    await call(onMessage, thread, msg("what's pending?"), vi.fn(), ctxFor(mastra));

    expect(posts).toHaveLength(1);
    expect((posts[0] as { raw: string }).raw).toContain('Chat budget used');
  });

  it('still answers when the agent run fails', async () => {
    const { onMessage } = handlers();
    const { mastra, generate } = fakeMastra();
    generate.mockRejectedValueOnce(new Error('model unavailable'));
    const { thread, posts } = fakeThread(`discord:g1:${CHANNEL}`);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await call(onMessage, thread, msg('hi'), vi.fn(), ctxFor(mastra));

    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatch(/something went wrong/);
    error.mockRestore();
  });
});

describe('slash commands over the Gateway', () => {
  const original = /\/webhooks\/test-app-id\/itok\/messages\/@original$/;
  const slash = (command: string, extra: Record<string, unknown> = {}, userId = 'u-owner') =>
    ({ command, text: '', user: { userId }, raw: { token: 'itok', channel_id: CHANNEL, ...extra } }) as never;

  it('/docker-check answers privately, then runs the check workflow without the LLM', async () => {
    const calls = mockFetch([{ match: original, respond: () => new Response(null, { status: 200 }) }]);
    const { mastra, generate, start } = fakeMastra();
    const defaultHandler = vi.fn();

    await onSlashCommand(slash('/docker-check'), defaultHandler, ctxFor(mastra));

    expect(calls[0].method).toBe('PATCH');
    expect(JSON.parse(calls[0].body!).content).toMatch(/Running Docker update check/);
    expect(mastra.getWorkflow).toHaveBeenCalledWith('dockerUpdateCycleWorkflow');
    expect(start).toHaveBeenCalledWith({ inputData: { stateFilter: 'all' } });
    expect(generate).not.toHaveBeenCalled();
    expect(defaultHandler).not.toHaveBeenCalled();
  });

  it('/agents status answers from local state', async () => {
    const calls = mockFetch([{ match: original, respond: () => new Response(null, { status: 200 }) }]);

    await onSlashCommand(slash('/agents', { data: { options: [] } }), vi.fn(), ctxFor(fakeMastra().mastra));

    expect(JSON.parse(calls[0].body!).content).toMatch(/Post-update watchdog/);
  });

  it('never sends an unknown command to the agent', async () => {
    const calls = mockFetch([{ match: original, respond: () => new Response(null, { status: 200 }) }]);
    const { mastra, generate } = fakeMastra();
    const defaultHandler = vi.fn();

    await onSlashCommand(slash('/rm-rf'), defaultHandler, ctxFor(mastra));

    expect(defaultHandler).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(JSON.parse(calls[0].body!).content).toContain('Unknown command');
  });

  it('/agents pause works for approvers only', async () => {
    process.env.DISCORD_APPROVER_IDS = 'u-approver';
    try {
      const pause = (userId: string) =>
        slash('/agents', { data: { options: [{ name: 'action', value: 'pause' }] } }, userId);

      let calls = mockFetch([{ match: original, respond: () => new Response(null, { status: 200 }) }]);
      await onSlashCommand(pause('u-stranger'), vi.fn(), ctxFor(fakeMastra().mastra));
      expect(JSON.parse(calls[0].body!).content).toContain('not on the list');
      expect(readStore().agents['post-update-watchdog']?.paused ?? false).toBe(false);

      calls = mockFetch([{ match: original, respond: () => new Response(null, { status: 200 }) }]);
      await onSlashCommand(pause('u-approver'), vi.fn(), ctxFor(fakeMastra().mastra));
      expect(JSON.parse(calls[0].body!).content).toMatch(/Paused: Post-update watchdog/);
      expect(readStore().agents['post-update-watchdog']?.paused).toBe(true);
    } finally {
      delete process.env.DISCORD_APPROVER_IDS;
      rmSync(agentStatePath(), { force: true });
    }
  });
});

describe('approval buttons over the Gateway', () => {
  const storePath = process.env.DISCORD_PENDING_PATH!;
  const pendingItem = (name: string) => ({ containerName: name, currentVersion: '1', latestVersion: '2', warnings: [] });
  const followups = () =>
    mockFetch([{ method: 'POST', match: /\/webhooks\/test-app-id\/itok$/, respond: () => json({ id: 'f1' }) }]);
  const click = (actionId: string, userId = 'u-approver') =>
    ({ actionId, user: { userId }, raw: { token: 'itok' }, thread: null }) as never;

  beforeEach(() => {
    if (existsSync(storePath)) rmSync(storePath);
  });
  afterEach(() => {
    delete process.env.DISCORD_APPROVER_IDS;
  });

  it('passes other buttons (tool approvals, Continue) to the default handler', async () => {
    const defaultHandler = vi.fn(async () => {});
    await onAction(click('tool_approve:call1'), defaultHandler, ctxFor(fakeMastra().mastra));
    expect(defaultHandler).toHaveBeenCalledOnce();
  });

  it('refuses clicks from users not in DISCORD_APPROVER_IDS, privately', async () => {
    process.env.DISCORD_APPROVER_IDS = 'u-approver';
    const calls = followups();
    savePending('run1', CHANNEL, [pendingItem('radarr')]);
    const { mastra, start } = fakeMastra();

    await onAction(click('apply_one:run1:radarr', 'u-stranger'), vi.fn(), ctxFor(mastra));

    expect(start).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0].body!)).toMatchObject({ flags: 64 });
    expect(JSON.parse(calls[0].body!).content).toContain('not on the list');
    expect(getPending('run1')?.containers).toHaveLength(1);
  });

  it('applies for an approver, never edits the approval message, and clears what succeeded', async () => {
    process.env.DISCORD_APPROVER_IDS = 'u-approver';
    const calls = followups();
    savePending('run1', CHANNEL, [pendingItem('radarr'), pendingItem('sonarr')]);
    const { mastra, start } = fakeMastra({
      start: async () => ({
        status: 'success',
        result: { succeeded: [{ containerName: 'radarr', success: true, message: 'ok' }], failed: [], skipped: [] },
      }),
    });

    await onAction(click('apply_one:run1:radarr'), vi.fn(), ctxFor(mastra));
    await flush();

    expect(start).toHaveBeenCalledWith({ inputData: { containers: [{ containerName: 'radarr' }], dryRun: false } });
    expect(calls.every((c) => c.method === 'POST' && !c.url.endsWith('@original'))).toBe(true);
    expect(JSON.parse(calls[0].body!).content).toMatch(/Applying \*\*radarr\*\*/);
    expect(getPending('run1')?.containers.map((c) => c.containerName)).toEqual(['sonarr']);
  });

  const applyReport = (succeeded: string[], failed: string[] = []) => ({
    status: 'success',
    result: {
      succeeded: succeeded.map((containerName) => ({ containerName, success: true, message: 'ok' })),
      failed: failed.map((containerName) => ({ containerName, success: false, message: 'still on old image' })),
      skipped: [],
    },
  });
  /** Every answer to the click, follow-up or edit, in order. */
  const replies = () => mockFetch([{ match: /\/webhooks\/test-app-id\/itok/, respond: () => json({ id: 'f1' }) }]);
  const texts = (calls: { body?: string }[]) => calls.map((c) => JSON.parse(c.body!).content as string);

  it('says so when the button belongs to an approval that is gone', async () => {
    const calls = replies();
    const { mastra, start } = fakeMastra();

    await onAction(click('apply_one:gone:radarr'), vi.fn(), ctxFor(mastra));
    await flush();

    expect(start).not.toHaveBeenCalled();
    expect(texts(calls).join(' ')).toContain('not waiting in this approval any more');
  });

  it('keeps the approval when the update failed, so the button can be retried', async () => {
    const calls = replies();
    savePending('run1', CHANNEL, [pendingItem('radarr')]);
    const { mastra } = fakeMastra({ start: async () => applyReport([], ['radarr']) });

    await onAction(click('apply_one:run1:radarr'), vi.fn(), ctxFor(mastra));
    await flush();

    expect(getPending('run1')?.containers.map((c) => c.containerName)).toEqual(['radarr']);
    expect(texts(calls).join(' ')).toContain('still works');
  });

  it('ignores a second click while the first apply is still running', async () => {
    const calls = replies();
    savePending('run1', CHANNEL, [pendingItem('radarr')]);
    let finish!: (v: unknown) => void;
    const { mastra, start } = fakeMastra({ start: () => new Promise((r) => (finish = r)) });

    // The handler waits for the apply, so the first click is still in flight
    // when the second one arrives (as two real clicks would be).
    const first = onAction(click('apply_one:run1:radarr'), vi.fn(), ctxFor(mastra));
    await flush();
    await onAction(click('apply_all:run1'), vi.fn(), ctxFor(mastra));
    await flush();

    expect(start).toHaveBeenCalledTimes(1);
    expect(texts(calls).at(-1)).toContain('already being applied');

    finish(applyReport(['radarr']));
    await first;
    await flush();
    expect(getPending('run1')).toBeNull();
  });
});

describe('hardenDiscordAdapter', () => {
  const fakeAdapter = (sessionMs: () => number, clock: { t: number }) => {
    const adapter = {
      handleWebhook: vi.fn(async () => new Response('ok')),
      startGatewayListener: vi.fn(async (options: { waitUntil?: (p: Promise<unknown>) => void }) => {
        const ms = sessionMs();
        options.waitUntil?.(Promise.resolve().then(() => { clock.t += ms; }));
        return new Response('listening');
      }),
    };
    return adapter as unknown as Parameters<typeof hardenDiscordAdapter>[0] & typeof adapter;
  };

  it("answers 404 on Mastra's unauthenticated channel webhook, even with the bot token", async () => {
    const clock = { t: 0 };
    const adapter = hardenDiscordAdapter(fakeAdapter(() => 0, clock));
    const res = await adapter.handleWebhook(
      new Request('http://x/api/agents/dockerManagerAgent/channels/discord/webhook', {
        method: 'POST',
        headers: { 'x-discord-gateway-token': 'test-bot-token' },
        body: '{}',
      }),
    );
    expect(res.status).toBe(404);
  });

  it('backs off exponentially while sessions fail fast, and resets after a healthy one', async () => {
    const clock = { t: 0 };
    let next = 100;
    const sleeps: number[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const adapter = hardenDiscordAdapter(fakeAdapter(() => next, clock), {
      baseDelayMs: 5_000,
      now: () => clock.t,
      sleep: async (ms) => { sleeps.push(ms); },
    });

    const session = async () => {
      let done!: Promise<unknown>;
      await adapter.startGatewayListener({ waitUntil: (p) => { done = p; } }, 1000);
      await done;
    };

    for (let i = 0; i < 3; i++) await session();
    expect(sleeps).toEqual([5_000, 10_000, 20_000]);

    next = 2 * GATEWAY_MIN_HEALTHY_MS; // a healthy session resets the backoff
    await session();
    next = 100;
    await session();
    expect(sleeps).toEqual([5_000, 10_000, 20_000, 5_000]);

    for (let i = 0; i < 12; i++) await session();
    expect(Math.max(...sleeps)).toBe(GATEWAY_MAX_BACKOFF_MS);
    error.mockRestore();
  });
});
