/**
 * Post-update watchdog end to end: real state store, real scheduler (with the
 * wake scheduling captured), real rules, Unraid and Discord over mocked HTTP, and
 * a fake brain in place of the LLM.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setWakeSender, type WakeEvent } from '../../src/autonomy/schedule';
import { agentStatePath, readStore } from '../../src/autonomy/state';
import { setPaused } from '../../src/autonomy/budget';
import {
  HEARTBEAT_KEY,
  runWatchdogWake,
  startWatches,
  watchKey,
  type BrainOutput,
  type Think,
} from '../../src/autonomy/watchdog';
import { json, mockFetch, unraidContainersResponse, type RecordedCall } from '../helpers/fetch-mock';

const T0 = Date.parse('2026-12-02T12:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

let sent: WakeEvent[];
let status: string;
let state: string;
let discord: RecordedCall[];

function installHttp() {
  const calls = mockFetch([
    {
      match: 'http://unraid.test/graphql',
      respond: () =>
        unraidContainersResponse([
          { id: 'c1', name: 'radarr', image: 'lscr.io/linuxserver/radarr:latest', imageId: 'sha256:new', state, status },
        ]),
    },
    { method: 'POST', match: /discord\.com\/api\/v10\/channels\/test-channel\/messages$/, respond: () => json({ id: 'm1' }) },
  ]);
  discord = calls;
  return calls;
}

const discordPosts = () => discord.filter((c) => c.url.includes('discord.com')).map((c) => JSON.parse(c.body!));

function brain(output: Partial<BrainOutput>) {
  return vi.fn<Think>(async () => ({
    output: { verdict: 'recovered', summary: 's', advice: '', nextCheckMinutes: null, reason: 'r', ...output },
    model: 'openai/gpt-6.1-terra',
    inputTokens: 1000,
    outputTokens: 500,
  }));
}

/** Fire the latest scheduled wake at `minutes` after the update. */
async function fireLatest(minutes: number, think: Think) {
  const event = sent[sent.length - 1];
  return runWatchdogWake(event.inputData, { think, now: () => at(minutes) });
}

beforeEach(async () => {
  rmSync(agentStatePath(), { force: true });
  sent = [];
  setWakeSender(async (e) => {
    sent.push(e);
  });
  status = 'Up 5 minutes';
  state = 'RUNNING';
  installHttp();
  await startWatches([{ container: 'radarr', previousImageId: 'sha256:old', newImageId: 'sha256:new' }], at(0));
});

afterEach(() => {
  setWakeSender(null);
  rmSync(agentStatePath(), { force: true });
});

describe('post-update watchdog', () => {
  it('watches a healthy container for an hour with rules only, then closes quietly', async () => {
    const think = brain({});
    expect(sent).toHaveLength(1);
    expect(sent[0].runAt).toBe(at(5).getTime());

    const outcomes = [];
    for (const [m, s] of [[5, 'Up 5 minutes'], [15, 'Up 15 minutes'], [30, 'Up 30 minutes'], [60, 'Up About an hour']] as const) {
      status = s;
      outcomes.push(await fireLatest(m, think));
    }

    expect(outcomes).toEqual(['checking', 'checking', 'checking', 'healthy']);
    expect(think).not.toHaveBeenCalled();
    expect(discordPosts()).toHaveLength(0);
    expect(readStore().watches).toEqual({});
    expect(readStore().wakes).toEqual({});
  });

  it('asks the brain about a problem and posts one alert on a regression', async () => {
    status = 'Restarting (1) 10 seconds ago';
    state = 'RESTARTING';
    const think = brain({ verdict: 'regression', summary: 'radarr keeps crashing since the update.', advice: 'Roll back.' });

    expect(await fireLatest(5, think)).toBe('brain-regression');

    expect(think).toHaveBeenCalledOnce();
    expect(think.mock.calls[0][0]).toMatch(/restart-looping/);
    const [post] = discordPosts();
    expect(post.embeds[0].title).toMatch(/radarr: likely regression/);
    expect(post.embeds[0].fields).toEqual(
      expect.arrayContaining([{ name: 'Suggestion', value: 'Roll back.' }]),
    );
    expect(readStore().watches).toEqual({});
    expect(readStore().agents['post-update-watchdog']?.today.llmWakes).toBe(1);
  });

  it("lets the brain pick when to look again, clamped to the agent's limits", async () => {
    status = 'Up 15 minutes (unhealthy)';
    const think = brain({ verdict: 'keep-watching', nextCheckMinutes: 1, reason: 'migration running' });

    expect(await fireLatest(15, think)).toBe('brain-watching');

    const wake = sent[sent.length - 1];
    expect(wake.runAt).toBe(at(15 + 15).getTime()); // asked for 1 min, got the 15-min floor
    expect(readStore().wakes[watchKey('radarr')].reason).toBe('migration running');
    expect(discordPosts()).toHaveLength(0);
  });

  it('falls back to a rules-only alert when the LLM budget is spent', async () => {
    vi.stubEnv('AGENT_DAILY_BUDGET_USD', '0');
    status = 'Exited (1) 1 minute ago';
    state = 'EXITED';
    const think = brain({});

    expect(await fireLatest(5, think)).toBe('rule-alert');

    expect(think).not.toHaveBeenCalled();
    const [post] = discordPosts();
    expect(post.embeds[0].title).toMatch(/radarr looks unhealthy/);
    expect(post.embeds[0].footer.text).toMatch(/rules only \(daily budget/);
  });

  it('caps LLM calls per watch, then alerts with rules', async () => {
    status = 'Up 15 minutes (unhealthy)';
    const think = brain({ verdict: 'keep-watching', nextCheckMinutes: 30 });

    expect(await fireLatest(15, think)).toBe('brain-watching');
    expect(await fireLatest(45, think)).toBe('brain-watching');
    expect(await fireLatest(75, think)).toBe('brain-watching');
    expect(await fireLatest(105, think)).toBe('rule-alert');

    expect(think).toHaveBeenCalledTimes(3);
    expect(discordPosts()).toHaveLength(1);
  });

  it('ignores a stale wake that was replaced by a newer one', async () => {
    const stale = sent[0].inputData;
    await startWatches([{ container: 'radarr', newImageId: 'sha256:new' }], at(1));
    expect(await runWatchdogWake(stale, { think: brain({}), now: () => at(5) })).toBe('stale');
  });

  it('does nothing while paused, and the heartbeat leaves paused agents alone', async () => {
    setPaused('post-update-watchdog', true);
    expect(await fireLatest(5, brain({}))).toBe('paused');
    const before = sent.length;
    await runWatchdogWake({ key: HEARTBEAT_KEY, wakeId: '' }, { think: brain({}), now: () => at(60) });
    expect(sent).toHaveLength(before);
    setPaused('post-update-watchdog', false);
  });

  it('heartbeat re-arms a lost wake and closes watches older than a day', async () => {
    // The 5-minute wake was never delivered.
    await runWatchdogWake({ key: HEARTBEAT_KEY, wakeId: '' }, { think: brain({}), now: () => at(30) });
    expect(sent).toHaveLength(2);
    expect(readStore().watches.radarr).toBeDefined();

    await runWatchdogWake({ key: HEARTBEAT_KEY, wakeId: '' }, { think: brain({}), now: () => at(25 * 60) });
    expect(readStore().watches).toEqual({});
  });
});

describe('post-update watchdog: heartbeat over all containers', () => {
  let images: Record<string, string>;
  let states: Record<string, string>;

  beforeEach(() => {
    images = { unpackerr: 'sha256:u1', mastra: 'sha256:m1' };
    states = { unpackerr: 'RUNNING', mastra: 'RUNNING' };
    discord = mockFetch([
      {
        match: 'http://unraid.test/graphql',
        respond: () =>
          unraidContainersResponse([
            { id: 'srv:c2', name: 'unpackerr', image: 'golift/unpackerr:latest', imageId: images.unpackerr, state: states.unpackerr, status: 'Up 2 hours' },
            { id: 'srv:aaaaaaaaaaaa0000', name: 'mastra', image: 'o0atomos0o/mastra-app:latest', imageId: images.mastra, state: states.mastra, status: 'Up 1 minute' },
          ]),
      },
      { method: 'POST', match: /discord\.com\/api\/v10\/channels\/test-channel\/messages$/, respond: () => json({ id: 'm1' }) },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'ab-'));
    writeFileSync(join(dir, 'ab.log'), "[15.12.2026 04:09:32][ℹ️][unpackerr] 'unpackerr' updated.\n");
    vi.stubEnv('APPDATA_BACKUP_LOG_PATH', join(dir, 'ab.log'));
    vi.stubEnv('HOSTNAME', 'aaaaaaaaaaaa');
  });

  const heartbeatAt = (minutes: number) => runWatchdogWake({ key: HEARTBEAT_KEY, wakeId: '' }, { think: brain({}), now: () => at(minutes) });
  const outsidePosts = () => discordPosts().filter((p) => p.embeds?.[0]?.title?.startsWith('🔄'));

  it('says who updated a container, once, and watches it like its own updates', async () => {
    await heartbeatAt(30); // first look: only records what runs
    expect(outsidePosts()).toEqual([]);

    images.unpackerr = 'sha256:u2';
    await heartbeatAt(60);
    const posts = outsidePosts();
    expect(posts).toHaveLength(1);
    expect(posts[0].embeds[0].title).toBe('🔄 Updated outside the bot (1)');
    expect(posts[0].embeds[0].description).toContain('**unpackerr**: by Appdata Backup at 04:09 (15.12.2026)');
    expect(readStore().watches.unpackerr).toMatchObject({
      previousImageId: 'sha256:u1',
      newImageId: 'sha256:u2',
      source: 'Appdata Backup at 04:09 (15.12.2026)',
    });

    await heartbeatAt(90);
    expect(outsidePosts()).toHaveLength(1);
  });

  it('reminds daily of a container left off, until it runs again', async () => {
    const reminders = () => discordPosts().filter((p) => p.embeds?.[0]?.title?.startsWith('⏹️'));
    states.unpackerr = 'EXITED';
    states.mastra = 'EXITED'; // the bot itself: never mentioned
    await heartbeatAt(0);
    await heartbeatAt(90);
    expect(reminders()).toEqual([]); // still within the grace time
    await heartbeatAt(120);
    await heartbeatAt(150);
    expect(reminders()).toHaveLength(1);
    expect(reminders()[0].embeds[0].title).toBe('⏹️ Not running (1)');
    expect(reminders()[0].embeds[0].description).toContain('**unpackerr**: off for at least 2 h');
    await heartbeatAt(120 + 24 * 60);
    expect(reminders()).toHaveLength(2);

    states.unpackerr = 'RUNNING';
    await heartbeatAt(120 + 48 * 60);
    expect(reminders()).toHaveLength(2);
  });

  it("leaves out the bot's own container, which every deploy recreates", async () => {
    await heartbeatAt(30);
    images.mastra = 'sha256:m2';
    await heartbeatAt(60);
    expect(outsidePosts()).toEqual([]);
    expect(readStore().watches.mastra).toBeUndefined();
  });
});
