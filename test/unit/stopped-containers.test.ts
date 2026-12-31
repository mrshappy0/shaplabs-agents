/**
 * The daily reminder of containers that are off: when it is due, and who is left out.
 */
import { rmSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addIgnore } from '../../src/autonomy/ignores';
import { agentStatePath, readStore } from '../../src/autonomy/state';
import { stoppedReminders } from '../../src/autonomy/stopped-containers';

const T0 = new Date('2026-12-29T03:00:00Z');
const hours = (h: number) => new Date(T0.getTime() + h * 3600_000);
const off = (...names: string[]) => names.map((name) => ({ name, state: 'EXITED', status: 'Created' }));
const on = (...names: string[]) => names.map((name) => ({ name, state: 'RUNNING', status: 'Up 2 hours' }));
const names = (r: Array<{ container: string }>) => r.map((x) => x.container);

describe('stoppedReminders', () => {
  beforeEach(() => rmSync(agentStatePath(), { force: true }));

  it('waits out a backup or update, then reminds once a day', () => {
    expect(stoppedReminders(off('radarr'), T0)).toEqual([]);
    expect(stoppedReminders(off('radarr'), hours(1))).toEqual([]);
    expect(names(stoppedReminders(off('radarr'), hours(2)))).toEqual(['radarr']);
    expect(stoppedReminders(off('radarr'), hours(20))).toEqual([]);
    expect(names(stoppedReminders(off('radarr'), hours(26)))).toEqual(['radarr']);
  });

  it('puts everything that is off in one message', () => {
    stoppedReminders(off('radarr'), T0);
    stoppedReminders(off('radarr'), hours(2));
    stoppedReminders(off('radarr', 'sonarr'), hours(10));
    expect(names(stoppedReminders(off('radarr', 'sonarr'), hours(12)))).toEqual(['radarr', 'sonarr']);
    expect(stoppedReminders(off('radarr', 'sonarr'), hours(26))).toEqual([]);
  });

  it('starts over when the container ran in between', () => {
    stoppedReminders(off('radarr'), T0);
    stoppedReminders(on('radarr'), hours(1));
    expect(readStore().stopped).toEqual({});
    expect(stoppedReminders(off('radarr'), hours(2))).toEqual([]);
  });

  it('never mentions containers kept off on purpose, or ignored ones', () => {
    addIgnore({ agent: 'post-update-watchdog', pattern: 'container:lidarr', reason: 'not used' }, T0);
    const all = off('code', 'iperf3', 'lidarr', 'radarr');
    stoppedReminders(all, T0);
    expect(names(stoppedReminders(all, hours(2)))).toEqual(['radarr']);
  });

  it('takes the kept-off list from KEEP_STOPPED_CONTAINERS', () => {
    vi.stubEnv('KEEP_STOPPED_CONTAINERS', 'Radarr, code');
    stoppedReminders(off('radarr', 'iperf3'), T0);
    expect(names(stoppedReminders(off('radarr', 'iperf3'), hours(2)))).toEqual(['iperf3']);
  });
});
