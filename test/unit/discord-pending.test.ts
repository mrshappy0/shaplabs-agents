import { existsSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deletePending,
  getPending,
  findLivePending,
  pruneExpired,
  removeContainerFromPending,
  savePending,
} from '../../src/utils/discord-pending';

const storePath = process.env.DISCORD_PENDING_PATH!;

const c = (name: string) => ({
  containerName: name,
  currentVersion: '1.0.0',
  latestVersion: '2.0.0',
  warnings: ['check config'],
});

describe('discord-pending store', () => {
  beforeEach(() => {
    if (existsSync(storePath)) rmSync(storePath);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns null for an unknown run', () => {
    expect(getPending('missing')).toBeNull();
  });

  it('round-trips saved containers', () => {
    savePending('run1', 'chan', [c('radarr'), c('sonarr')]);
    expect(getPending('run1')).toEqual({ channelId: 'chan', containers: [c('radarr'), c('sonarr')] });
  });

  it('deletes a run', () => {
    savePending('run1', 'chan', [c('radarr')]);
    deletePending('run1');
    expect(getPending('run1')).toBeNull();
  });

  it('removes a single container and drops the run when it empties', () => {
    savePending('run1', 'chan', [c('radarr'), c('sonarr')]);
    removeContainerFromPending('run1', 'radarr');
    expect(getPending('run1')?.containers.map((x) => x.containerName)).toEqual(['sonarr']);
    removeContainerFromPending('run1', 'sonarr');
    expect(getPending('run1')).toBeNull();
  });

  it('prunes only entries older than 7 days', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    savePending('old', 'chan', [c('a')]);
    vi.setSystemTime(new Date('2026-01-07T20:00:00Z'));
    savePending('new', 'chan', [c('b')]);
    vi.setSystemTime(new Date('2026-01-08T01:00:00Z'));
    pruneExpired();
    expect(getPending('old')).toBeNull();
    expect(getPending('new')).not.toBeNull();
  });

  it('keeps one live approval per container: a newer run supersedes older buttons', () => {
    savePending('run1', 'chan', [c('radarr'), c('sonarr')]);
    savePending('run2', 'chan', [{ ...c('radarr'), latestVersion: '2.1.0' }]);
    expect(getPending('run1')?.containers.map((x) => x.containerName)).toEqual(['sonarr']);
    expect(findLivePending('radarr')).toMatchObject({ runId: 'run2', latestVersion: '2.1.0' });

    savePending('run3', 'chan', [c('sonarr')]);
    expect(getPending('run1')).toBeNull(); // emptied → dropped
  });

  it('ignores expired approvals when looking up a container', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    savePending('run1', 'chan', [c('radarr')]);
    expect(findLivePending('radarr')).not.toBeNull();
    vi.setSystemTime(new Date('2026-01-09T00:00:00Z'));
    expect(findLivePending('radarr')).toBeNull();
  });
});
