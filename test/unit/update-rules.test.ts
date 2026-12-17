import { describe, expect, it } from 'vitest';
import {
  changelogBetween,
  classifyUpdate,
  compareVersions,
  findBreakingLines,
  headline,
  isStatefulImage,
  newerChangelogSections,
  normalizeVersion,
  reviewAlwaysFromEnv,
} from '../../src/utils/update-rules';

describe('normalizeVersion', () => {
  it.each([
    ['v1.2.3', '1.2.3'],
    ['10.10.7ubu2404-ls75', '10.10.7'],
    ['5.2.6.8376-ls123', '5.2.6.8376'],
    ['version-5.2.6.8376', '5.2.6.8376'],
    ['release-4.0.1', '4.0.1'],
    ['1.36.1-r0', '1.36.1'],
    ['latest', 'latest'],
  ])('%s → %s', (raw, expected) => {
    expect(normalizeVersion(raw)).toBe(expected);
  });

  it('compares linuxserver build strings against upstream tags', () => {
    expect(compareVersions('10.10.7ubu2404-ls75', 'v10.11.2')).toBe(-1);
    expect(compareVersions('10.10.7ubu2404-ls75', 'v10.10.7')).toBe(0);
    expect(compareVersions('latest', 'v1.0.0')).toBeNull();
  });
});

describe('classifyUpdate', () => {
  const base = { containerName: 'radarr', image: 'ghcr.io/hotio/radarr', tag: 'latest', currentVersion: null, latestVersion: null };

  it('treats a patch bump with clean notes as safe', () => {
    const c = classifyUpdate({ ...base, currentVersion: '5.2.6', latestVersion: 'v5.2.7', changelog: '## v5.2.7 (2026-11-30)\n- Fixed a crash' });
    expect(c.bucket).toBe('safe');
  });

  it('asks for review on a major bump', () => {
    const c = classifyUpdate({ ...base, currentVersion: '5.2.6', latestVersion: 'v6.0.0' });
    expect(c.bucket).toBe('reviewFirst');
    expect(c.reasons[0]).toContain('Major version bump 5 → 6');
  });

  it('asks for review on a 0.x minor bump', () => {
    expect(classifyUpdate({ ...base, currentVersion: '0.17.3', latestVersion: '0.18.0' }).bucket).toBe('reviewFirst');
    expect(classifyUpdate({ ...base, currentVersion: '0.17.3', latestVersion: '0.17.7' }).bucket).toBe('safe');
  });

  it('skips a pre-release unless the user runs a pre-release tag', () => {
    expect(classifyUpdate({ ...base, latestVersion: 'v2.0.0-rc1' }).bucket).toBe('skip');
    expect(classifyUpdate({ ...base, tag: 'nightly', latestVersion: 'v2.0.0-rc1' }).bucket).not.toBe('skip');
  });

  it('flags explicit breaking-change notes, but only in releases newer than the running one', () => {
    const changelog = [
      '## v5.3.0 (2026-11-30)\n- BREAKING: config moved to /config/app.yml',
      '## v5.2.0 (2026-10-01)\n- Breaking change: old thing (already installed)',
    ].join('\n\n');
    const c = classifyUpdate({ ...base, currentVersion: '5.2.0', latestVersion: 'v5.3.0', changelog });
    expect(c.bucket).toBe('reviewFirst');
    expect(c.reasons).toHaveLength(1);
    expect(c.reasons[0]).toContain('config moved');
  });

  it('does not treat routine "removed"/"deprecated" wording as breaking', () => {
    const c = classifyUpdate({
      ...base,
      currentVersion: '1.0.0',
      latestVersion: '1.0.1',
      changelog: '## v1.0.1 (2026-11-30)\n- Removed unused translations\n- Deprecated an internal helper',
    });
    expect(c.bucket).toBe('safe');
  });

  it('always asks for review on database images', () => {
    expect(isStatefulImage('ghcr.io/immich-app/postgres')).toBe(true);
    expect(isStatefulImage('lscr.io/linuxserver/mariadb')).toBe(true);
    expect(isStatefulImage('bitnami/redis')).toBe(true);
    expect(isStatefulImage('ghcr.io/hotio/radarr')).toBe(false);
    expect(classifyUpdate({ ...base, containerName: 'mariadb', image: 'lscr.io/linuxserver/mariadb' }).bucket).toBe('reviewFirst');
  });

  it('honours DOCKER_UPDATE_REVIEW_ALWAYS', () => {
    const reviewAlways = reviewAlwaysFromEnv(' Immich , jellyfin');
    expect(reviewAlways).toEqual(['immich', 'jellyfin']);
    const c = classifyUpdate({ ...base, containerName: 'Jellyfin', image: 'lscr.io/linuxserver/jellyfin', reviewAlways });
    expect(c.bucket).toBe('reviewFirst');
  });

  it('treats an unversioned floating-tag rebuild as safe', () => {
    expect(classifyUpdate(base)).toMatchObject({ bucket: 'safe' });
  });
});

describe('newerChangelogSections', () => {
  it('keeps everything when the running version is unknown', () => {
    expect(newerChangelogSections('## v2 (x)\na\n\n## v1 (y)\nb', null)).toHaveLength(2);
  });
});

describe('headline', () => {
  it('summarises counts', () => {
    expect(headline({ total: 42, safe: 2, reviewFirst: 1, skip: 0, errors: 1 })).toBe(
      'Checked 41/42: 2 safe updates, 1 to review. 1 could not be checked.',
    );
    expect(headline({ total: 42, safe: 0, reviewFirst: 0, skip: 0, errors: 0 })).toBe(
      'Checked 42/42: everything is up to date.',
    );
  });
});

describe('build numbers and changelogBetween', () => {
  it('compares *arr build numbers instead of calling them equal', () => {
    expect(compareVersions('7.0.3.10912', '7.0.3.10918')).toBe(-1);
    expect(compareVersions('v7.0.3.10918', '7.0.3.10918')).toBe(0);
    expect(compareVersions('4.0.20', '4.0.20.0')).toBe(0);
  });

  const log = [
    '## v7.1.0.10948 (2026-11-23) [pre-release]\n- BREAKING: new db',
    '## v7.0.3.10918 (2026-11-16)\n- Fixed a crash',
    '## v7.0.2.10888 (2026-11-08)\n- Older',
  ].join('\n\n');

  it('keeps only stable releases after current and up to the target', () => {
    const out = changelogBetween(log, '7.0.2.10888', '7.0.3.10918');
    expect(out).toContain('Fixed a crash');
    expect(out).not.toContain('Older');
    expect(out).not.toContain('BREAKING');
  });

  it('is empty for a same-version rebuild, and keeps pre-releases only on a pre-release channel', () => {
    expect(changelogBetween(log, '7.0.3.10918', '7.0.3.10918')).toBe('');
    expect(changelogBetween(log, '7.0.3.10918', null, true)).toContain('BREAKING');
  });
});

describe('app version labels and Jackett notes', () => {
  it('accepts real versions and rejects tags, hashes and OS releases', async () => {
    const { looksLikeAppVersion } = await import('../../src/mastra/tools/docker-tools');
    for (const v of ['4.0.20.3014', 'v1.2', 'release-2.3.0.455', '10.10.7-ls75', '12.4']) expect(looksLikeAppVersion(v)).toBe(true);
    for (const v of ['latest-amd64', '8d8ce4ad-ls35', 'develop', '24.04', '7']) expect(looksLikeAppVersion(v)).toBe(false);
  });

  it('reads removed indexers from Jackett release notes', async () => {
    const { removedJackettIndexers } = await import('../../src/utils/app-checks');
    const notes =
      '* a575eecbf0 periodical: removed. resolves #17022\n* 9b6cc9d22a sportshd: new cats\n* 1234567 bytepeer: removed\n';
    expect(removedJackettIndexers(notes)).toEqual(['periodical', 'bytepeer']);
  });
});

describe('rebuild days', () => {
  it('defaults to Sunday and accepts day lists or "daily"', async () => {
    const { rebuildDaysFromEnv, describeDays } = await import('../../src/utils/update-rules');
    expect(rebuildDaysFromEnv(undefined)).toEqual([0]);
    expect(rebuildDaysFromEnv('Sat, sunday')).toEqual([0, 6]);
    expect(rebuildDaysFromEnv('daily')).toHaveLength(7);
    expect(rebuildDaysFromEnv('nonsense')).toEqual([0]);
    expect(describeDays([0, 6])).toBe('Sundays, Saturdays');
  });
});

describe('breaking-change lines in commit lists', () => {
  it('ignores "migration" wording in a commit subject (Prowlarr false alarm)', () => {
    expect(findBreakingLines('* d6dcccd4256266c5b14cfc1e70c64221e20531bd Fix newznab redirect database migration')).toEqual([]);
  });

  it('lists a heading repeated across release sections once', () => {
    const notes = '## v3.4.3\n### Breaking Changes\n- x\n## v3.4.2\n### Breaking Changes\n- y\n## v3.4.1\n### Breaking Changes';
    expect(findBreakingLines(notes)).toEqual(['### Breaking Changes']);
  });

  it('still flags explicit breaking markers in a commit list', () => {
    expect(findBreakingLines('* a1b2c3d4 BREAKING: drop the v1 API')).toHaveLength(1);
  });

  it('still flags migration wording in prose release notes', () => {
    expect(findBreakingLines('A database migration runs on first start; it can take an hour.')).toHaveLength(1);
  });

  it('a 0.x minor bump still needs review even with only commit lines', () => {
    const r = classifyUpdate({
      containerName: 'jackett',
      image: 'ghcr.io/hotio/jackett',
      tag: 'latest',
      currentVersion: '0.25.84',
      latestVersion: '0.26.0',
      changelog: '## v0.26.0\n* 0123abcd Fix tracker database migration',
    });
    expect(r.bucket).toBe('reviewFirst');
  });
});
