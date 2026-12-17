/**
 * notifyUpdateReport: what reaches the Discord channel after a check.
 */
import { existsSync, rmSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockerReport } from '../../src/mastra/workflows/docker-update-cycle-workflow';
import { findLivePending } from '../../src/utils/discord-pending';
import { notifyUpdateReport } from '../../src/utils/discord-tools';
import { json, mockFetch } from '../helpers/fetch-mock';

const DISCORD = 'https://discord.com/api/v10/channels/test-channel/messages';

function report(over: Partial<DockerReport> = {}): DockerReport {
  return {
    summary: {
      checkedAt: '2026-12-02T18:00:00.000Z',
      totalContainers: 3,
      upToDate: 3,
      updatesAvailable: 0,
      composePinsToReview: 0,
      registryErrors: 0,
      headline: 'Checked 3/3: everything is up to date.',
    },
    safeToUpdate: [],
    reviewFirst: [],
    skip: [],
    composePinUpdates: [],
    registryErrors: [],
    upToDate: ['a', 'b', 'c'],
    ...over,
  };
}

const review = (name: string, latestVersion = '6.0.0') => ({
  containerName: name,
  currentVersion: '5.0.0',
  latestVersion,
  changesSummary: 'Big release.',
  warnings: ['Major version bump 5 → 6'],
});

const posts = (calls: { url: string; body?: string }[]) =>
  calls.filter((c) => c.url === DISCORD).map((c) => JSON.parse(c.body!) as { embeds: { title: string; fields?: { name: string }[] }[]; components?: unknown[] });

describe('notifyUpdateReport', () => {
  beforeEach(() => {
    const p = process.env.DISCORD_PENDING_PATH!;
    if (existsSync(p)) rmSync(p);
  });

  it('stays quiet in "actionable" mode when nothing needs doing', async () => {
    const calls = mockFetch([{ method: 'POST', match: DISCORD, respond: () => json({ id: 'm' }) }]);
    expect(await notifyUpdateReport(report(), 'actionable')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('always posts in "always" mode (/docker-check)', async () => {
    const calls = mockFetch([{ method: 'POST', match: DISCORD, respond: () => json({ id: 'm' }) }]);
    expect(await notifyUpdateReport(report(), 'always')).toBe('m');
    expect(posts(calls)).toHaveLength(1);
  });

  it('names the containers it left to the owner in the footer, and stays quiet about them otherwise', async () => {
    const calls = mockFetch([{ method: 'POST', match: DISCORD, respond: () => json({ id: 'm' }) }]);
    const r = report({ leftToYou: ['immich_server_vault', 'traefik'] });
    expect(await notifyUpdateReport(r, 'actionable')).toBeNull(); // not a reason to post

    await notifyUpdateReport(r, 'always');
    const footer = (posts(calls)[0].embeds[0] as { footer?: { text: string } }).footer!.text;
    expect(footer).toContain('Not checked, you update these yourself');
    expect(footer).toContain('immich_server_vault, traefik');
  });

  it('posts approval buttons once, not again on the next daily check', async () => {
    const calls = mockFetch([{ method: 'POST', match: DISCORD, respond: () => json({ id: 'm' }) }]);
    const r = report({ reviewFirst: [review('sonarr')] });

    await notifyUpdateReport(r, 'actionable');
    const first = posts(calls);
    expect(first).toHaveLength(1); // one message: the report with the buttons attached
    expect(first[0].components).toBeDefined();
    expect(first[0].embeds[0].fields!.map((f) => f.name)).toEqual(['🟡 Review First (1)', '👇 Approval']);
    expect(findLivePending('sonarr')).toMatchObject({ latestVersion: '6.0.0' });

    calls.length = 0;
    // Next day: same update still waiting → nothing new → quiet.
    expect(await notifyUpdateReport(r, 'actionable')).toBeNull();
    expect(calls).toHaveLength(0);

    // A manual check shows it as "still waiting", without new buttons.
    await notifyUpdateReport(r, 'always');
    const manual = posts(calls);
    expect(manual).toHaveLength(1);
    expect(manual[0].embeds[0].fields!.map((f) => f.name)).toEqual(['⏳ Still waiting for approval (1)']);
  });

  it('clears a waiting approval and says so when the container was updated outside the bot', async () => {
    const calls = mockFetch([{ method: 'POST', match: DISCORD, respond: () => json({ id: 'm' }) }]);
    await notifyUpdateReport(report({ reviewFirst: [review('unpackerr', '1.1.1')] }), 'actionable');
    expect(findLivePending('unpackerr')).not.toBeNull();

    calls.length = 0;
    // Next day the owner has updated it from Unraid: the check finds it up to date.
    await notifyUpdateReport(report({ upToDate: ['a', 'unpackerr'] }), 'actionable');
    const next = posts(calls);
    expect(next).toHaveLength(1);
    const field = next[0].embeds[0].fields!.find((f) => f.name.startsWith('✅ Updated outside the bot'))! as { name: string; value: string };
    expect(field.name).toBe('✅ Updated outside the bot (1)');
    expect(field.value).toContain('unpackerr');
    expect(findLivePending('unpackerr')).toBeNull();

    calls.length = 0;
    // Said once: the day after is quiet again.
    expect(await notifyUpdateReport(report({ upToDate: ['a', 'unpackerr'] }), 'actionable')).toBeNull();
  });

  it('keeps the warnings on a waiting update and reminds about it after 3 days, then every 3 days', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const day = 24 * 3600_000;
      const t0 = Date.parse('2026-12-05T18:00:00Z');
      vi.setSystemTime(t0);
      const calls = mockFetch([{ method: 'POST', match: DISCORD, respond: () => json({ id: 'm' }) }]);
      const r = report({ reviewFirst: [review('redis')], safeToUpdate: [{ containerName: 'jackett', currentVersion: '1', latestVersion: '2', changesSummary: 'Indexer fixes.' }] });
      await notifyUpdateReport(r, 'actionable');

      // Day 1: jackett is updating, redis waits. Redis comes first, with its warning.
      calls.length = 0;
      vi.setSystemTime(t0 + day);
      await notifyUpdateReport(r, 'actionable');
      const [day1] = posts(calls);
      expect(day1.embeds[0].fields!.map((f) => f.name)).toEqual(['⏳ Still waiting for approval (1)', '🟢 Updating now (1)']);
      expect((day1.embeds[0].fields![0] as unknown as { value: string }).value).toMatch(/Major version bump[\s\S]*waiting 1 day$/);

      // Day 2: nothing else to say → quiet.
      calls.length = 0;
      const waitingOnly = report({ reviewFirst: [review('redis')] });
      vi.setSystemTime(t0 + 2 * day);
      expect(await notifyUpdateReport(waitingOnly, 'actionable')).toBeNull();

      // Day 3: reminder.
      vi.setSystemTime(t0 + 3 * day);
      expect(await notifyUpdateReport(waitingOnly, 'actionable')).toBe('m');
      expect(posts(calls)[0].embeds[0].fields![0].name).toMatch(/^⏰ Reminder: still waiting for approval \(1\)/);
      expect(posts(calls)[0].components).toBeUndefined();

      // Day 4 and 5 quiet, day 6 reminds again.
      calls.length = 0;
      vi.setSystemTime(t0 + 4 * day);
      expect(await notifyUpdateReport(waitingOnly, 'actionable')).toBeNull();
      vi.setSystemTime(t0 + 6 * day);
      expect(await notifyUpdateReport(waitingOnly, 'actionable')).toBe('m');
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-prompts when a newer version replaces the one waiting for approval', async () => {
    const calls = mockFetch([{ method: 'POST', match: DISCORD, respond: () => json({ id: 'm' }) }]);
    await notifyUpdateReport(report({ reviewFirst: [review('sonarr', '6.0.0')] }), 'actionable');
    calls.length = 0;

    await notifyUpdateReport(report({ reviewFirst: [review('sonarr', '6.0.1')] }), 'actionable');

    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0].components).toBeDefined();
    expect(findLivePending('sonarr')).toMatchObject({ latestVersion: '6.0.1' });
  });
});
