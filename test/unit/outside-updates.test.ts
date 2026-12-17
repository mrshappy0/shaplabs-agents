/**
 * Noticing container updates made outside the bot, and saying who made them.
 */
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  BOT_UPDATE_LOST_HOLD_MS,
  backupUpdateSource,
  detectOutsideUpdates,
  noteBotUpdateEnded,
  noteBotUpdateStarted,
} from '../../src/autonomy/outside-updates';
import { agentStatePath } from '../../src/autonomy/state';

const T0 = new Date('2026-12-15T11:00:00Z');
const later = (min: number) => new Date(T0.getTime() + min * 60_000);
const seen = (imageId: string, state = 'RUNNING') => [
  { name: 'unpackerr', imageId, state },
  { name: 'radarr', imageId: 'sha256:r1', state: 'RUNNING' },
];

describe('detectOutsideUpdates', () => {
  beforeEach(() => rmSync(agentStatePath(), { force: true }));

  it('only records on the first run, then reports an image that changed', () => {
    expect(detectOutsideUpdates(seen('sha256:a'), T0)).toEqual([]);
    expect(detectOutsideUpdates(seen('sha256:a'), later(30))).toEqual([]);
    expect(detectOutsideUpdates(seen('sha256:b'), later(60))).toEqual([
      { container: 'unpackerr', previousImageId: 'sha256:a', newImageId: 'sha256:b', wasRunning: true },
    ]);
    // Said once.
    expect(detectOutsideUpdates(seen('sha256:b'), later(90))).toEqual([]);
  });

  it("does not report the bot's own update, also when Unraid shows the new image mid-update", () => {
    detectOutsideUpdates(seen('sha256:a'), T0);
    noteBotUpdateStarted('unpackerr', later(10));
    expect(detectOutsideUpdates(seen('sha256:b'), later(11))).toEqual([]);
    noteBotUpdateEnded('unpackerr', 'sha256:b', later(12));
    expect(detectOutsideUpdates(seen('sha256:b'), later(40))).toEqual([]);
  });

  it('counts a late image as the bot\'s when the bot lost track of its update, but not forever', () => {
    detectOutsideUpdates(seen('sha256:a'), T0);
    noteBotUpdateStarted('unpackerr', later(10));
    noteBotUpdateEnded('unpackerr', undefined, later(20));
    expect(detectOutsideUpdates(seen('sha256:b'), later(60))).toEqual([]);
    const afterHold = later(20 + BOT_UPDATE_LOST_HOLD_MS / 60_000 + 1);
    expect(detectOutsideUpdates(seen('sha256:b'), afterHold)).toEqual([]);
    expect(detectOutsideUpdates(seen('sha256:c'), later(400))).toHaveLength(1);
  });

  it('remembers a stopped container as stopped, and forgets removed ones', () => {
    detectOutsideUpdates(seen('sha256:a', 'EXITED'), T0);
    expect(detectOutsideUpdates(seen('sha256:b', 'EXITED'), later(30))[0].wasRunning).toBe(false);
    detectOutsideUpdates([{ name: 'radarr', imageId: 'sha256:r1', state: 'RUNNING' }], later(60));
    // Back with another image: a new container, not an update.
    expect(detectOutsideUpdates(seen('sha256:z'), later(90))).toEqual([]);
  });
});

describe('backupUpdateSource', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-'));
  const log = join(dir, 'ab.log');
  const now = new Date();
  writeFileSync(
    log,
    [
      "[15.12.2026 04:01:05][ℹ️][Main] Auto-Update for 'unpackerr' is enabled and update is available! Scheduling update after backup...",
      '[15.12.2026 04:09:29][ℹ️][unpackerr] Installing planned update for unpackerr...',
      "[15.12.2026 04:09:32][ℹ️][unpackerr] 'unpackerr' updated.",
      "[15.12.2026 04:09:45][ℹ️][radarr-asian] 'radarr-asian' updated.",
      "[15.12.2026 04:29:21][❌][adminer] Updating 'adminer' failed: it still runs the same image!",
    ].join('\n'),
  );

  it('names Appdata Backup and the time for a container its run updated', () => {
    expect(backupUpdateSource('unpackerr', now, log)).toBe('Appdata Backup at 04:09 (15.12.2026)');
    expect(backupUpdateSource('radarr-asian', now, log)).toBe('Appdata Backup at 04:09 (15.12.2026)');
  });

  it('says nothing for a container it did not update, a failed update, or a name that only contains another', () => {
    expect(backupUpdateSource('adminer', now, log)).toBeNull();
    expect(backupUpdateSource('radarr', now, log)).toBeNull();
    expect(backupUpdateSource('sonarr', now, log)).toBeNull();
  });

  it('ignores a log from an earlier run, and a missing log', () => {
    const old = new Date(now.getTime() - 2 * 24 * 3600_000);
    utimesSync(log, old, old);
    expect(backupUpdateSource('unpackerr', now, log)).toBeNull();
    expect(backupUpdateSource('unpackerr', now, join(dir, 'missing.log'))).toBeNull();
  });
});
