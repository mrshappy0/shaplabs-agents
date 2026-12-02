/**
 * The watchdog's rules: plain code that decides whether a container that was
 * just updated looks fine, is still starting, or has a problem worth an LLM.
 */
import { describe, expect, it } from 'vitest';
import { assess, uptimeUpperBoundSec } from '../../src/autonomy/watchdog';

describe('uptimeUpperBoundSec', () => {
  it.each([
    ['Up Less than a second', 1],
    ['Up 42 seconds', 43],
    ['Up About a minute', 120],
    ['Up 5 minutes', 360],
    ['Up 5 minutes (healthy)', 360],
    ['Up About an hour', 7200],
    ['Up 3 hours (unhealthy)', 4 * 3600],
    ['Up 2 days', 3 * 86400],
  ])('%s → %d', (status, seconds) => {
    expect(uptimeUpperBoundSec(status)).toBe(seconds);
  });

  it.each(['Exited (1) 2 minutes ago', 'Restarting (1) 5 seconds ago', 'Created', ''])('%s → null', (status) => {
    expect(uptimeUpperBoundSec(status)).toBeNull();
  });
});

const updatedAt = '2026-12-02T12:00:00.000Z';
const at = (minutes: number) => new Date(Date.parse(updatedAt) + minutes * 60_000).toISOString();
const obs = (minutes: number, status: string, state = 'RUNNING', imageId = 'sha256:new') => ({
  at: at(minutes),
  found: true,
  state,
  status,
  imageId,
});
const watch = { newImageId: 'sha256:new' };

describe('assess', () => {
  it('is ok when the container has been up since the update', () => {
    expect(assess(obs(15, 'Up 15 minutes (healthy)'), watch, updatedAt)).toEqual({ kind: 'ok' });
    expect(assess(obs(60, 'Up About an hour'), watch, updatedAt)).toEqual({ kind: 'ok' });
  });

  it('waits while the healthcheck is still starting', () => {
    expect(assess(obs(5, 'Up 4 minutes (health: starting)'), watch, updatedAt)).toEqual({ kind: 'starting' });
  });

  it('flags a container that restarted on its own after the update', () => {
    const a = assess(obs(30, 'Up 3 minutes'), watch, updatedAt);
    expect(a).toMatchObject({ kind: 'problem', problems: [expect.stringMatching(/restarted on its own/)] });
  });

  it('does not flag a restart the brain already saw (counted from sinceAt)', () => {
    expect(assess(obs(30, 'Up 3 minutes'), watch, at(27))).toEqual({ kind: 'ok' });
  });

  it.each([
    ['restart loop', obs(5, 'Restarting (1) 10 seconds ago', 'RESTARTING'), /restart-looping/],
    ['stopped', obs(5, 'Exited (1) 1 minute ago', 'EXITED'), /not running/],
    ['unhealthy', obs(15, 'Up 15 minutes (unhealthy)'), /healthcheck fails/],
  ])('flags a %s', (_name, o, pattern) => {
    expect(assess(o, watch, updatedAt)).toMatchObject({ kind: 'problem', problems: [expect.stringMatching(pattern)] });
  });

  it('flags a container that is gone', () => {
    expect(assess({ at: at(5), found: false }, watch, updatedAt)).toMatchObject({ kind: 'problem' });
  });

  it('notices someone else replaced the image (updated again or rolled back)', () => {
    expect(assess(obs(5, 'Up 1 minute', 'RUNNING', 'sha256:other'), watch, updatedAt)).toEqual({ kind: 'replaced' });
  });
});
