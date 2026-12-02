/**
 * notifyUpdateReport: what reaches the Discord channel after a check.
 */
import { existsSync, rmSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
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
