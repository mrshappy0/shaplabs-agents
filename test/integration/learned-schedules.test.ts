/**
 * The learned schedules end to end: the real nightly/weekly runner, the real
 * Navien recirculation use case, the real HA and learner clients, with only
 * HTTP (and HA's websocket) mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { WsCommand } from '../../src/integrations/home-assistant/ws';
import { rmSync } from 'node:fs';
import { HaClient } from '../../src/integrations/home-assistant/client';
import { runNightly, runWeekly } from '../../src/learned/runner';
import { navienRecirc } from '../../src/learned/use-cases/navien-recirc';
import { renderLearnedStatus } from '../../src/learned/status';
import { agentStatePath, readStore } from '../../src/autonomy/state';
import { learnedSchedulesWorkflow, LEARNED_SCHEDULES_CONFIG } from '../../src/mastra/workflows/learned-schedules-workflow';
import { json, mockFetch, type RecordedCall } from '../helpers/fetch-mock';

const HA = 'http://ha.test:8123';
const LEARNER = 'http://learner.test:8080';
// 03:00 in Denver on 2026-12-27.
const NOW = new Date('2026-12-27T10:00:00Z');

const score = (date: string, over: Record<string, unknown> = {}) => ({
  date,
  mode: 'shadow',
  model: { id: 'tsb' },
  windows: 4,
  draws: 10,
  hits: 7,
  misses: 3,
  wasted_windows: 1,
  hit_rate: 0.7,
  recirc_minutes: 40,
  burner_minutes: 90,
  gas_ccf: 0.5,
  all_draws: 14,
  presence_guard: { windows_skipped: 1, wasted_avoided: 1, hits_lost: 0 },
  ...over,
});

let ws: Mock<WsCommand>;
let posts: string[];
let automationState: string;
const deps = () => ({
  now: NOW,
  ha: () => new HaClient(HA, 'ha-token', navienRecirc.haPolicy, ws),
  post: async (t: string) => void posts.push(t),
});

function routes(overrides: { windows?: () => Response; score?: () => Response } = {}) {
  return mockFetch([
    { method: 'POST', match: `${LEARNER}/v1/use-cases/recirc/scores/2026-12-26`, respond: overrides.score ?? (() => json(score('2026-12-26'))) },
    {
      method: 'GET',
      match: `${LEARNER}/v1/use-cases/recirc/windows?date=2026-12-27`,
      respond:
        overrides.windows ??
        (() =>
          json({
            use_case: 'recirc',
            date: '2026-12-27',
            model: { id: 'tsb', version: 'v1', trained_through: '2026-12-27T00:00:00-07:00', history_days: 15 },
            slot_minutes: 15,
            slot_probabilities: [0, 0.1],
            windows: [
              { start: '2026-12-27T06:15:00-07:00', end: '2026-12-27T06:30:00-07:00', probability: 0.8 },
              { start: '2026-12-27T13:00:00-07:00', end: '2026-12-27T13:10:00-07:00', probability: 0.1 },
              { start: '2026-12-27T19:00:00-07:00', end: '2026-12-27T19:20:00-07:00', probability: 0.5 },
            ],
          })),
    },
    { method: 'PUT', match: `${LEARNER}/v1/use-cases/recirc/plans/2026-12-27`, respond: () => json({ ok: true }) },
    {
      method: 'GET',
      match: `${HA}/api/calendars/calendar.recirc_preheat?`,
      respond: () =>
        json([
          { uid: 'old-1', summary: 'Preheat hot water', description: '[learned:recirc] mode=shadow', start: { dateTime: '2026-12-27T06:00:00-07:00' }, end: { dateTime: '2026-12-27T06:30:00-07:00' } },
          { uid: 'mine', summary: 'Hand-made', description: 'added by a person', start: { dateTime: '2026-12-27T08:00:00-07:00' }, end: { dateTime: '2026-12-27T08:30:00-07:00' } },
        ]),
    },
    { method: 'POST', match: `${HA}/api/services/calendar/create_event`, respond: () => json([]) },
    {
      method: 'GET',
      match: `${HA}/api/states/automation.recirc_preheat_from_calendar`,
      respond: () => json({ entity_id: 'automation.recirc_preheat_from_calendar', state: automationState, last_changed: 't', attributes: {} }),
    },
  ]);
}

const creates = (calls: RecordedCall[]) => calls.filter((c) => c.url.endsWith('/calendar/create_event')).map((c) => JSON.parse(c.body!));

beforeEach(() => {
  process.env.LEARNER_URL = LEARNER;
  delete process.env.LEARNED_RECIRC_MODE;
  ws = vi.fn<WsCommand>(async () => null);
  posts = [];
  automationState = 'off';
  rmSync(agentStatePath(), { force: true });
});

afterEach(() => {
  delete process.env.LEARNER_URL;
  delete process.env.LEARNED_RECIRC_MODE;
});

describe('nightly run', () => {
  it('scores yesterday, replaces only its own events, writes shaped windows and saves the plan', async () => {
    const calls = routes();
    const [r] = await runNightly([navienRecirc], deps());

    expect(r.problem).toBeUndefined();
    expect(ws).toHaveBeenCalledTimes(1);
    expect(ws).toHaveBeenCalledWith(HA, 'ha-token', { type: 'calendar/event/delete', entity_id: 'calendar.recirc_preheat', uid: 'old-1' });

    // 0.1 dropped; the learner's windows already carry the lead, so they're written as given.
    expect(creates(calls).map((e) => [e.start_date_time, e.end_date_time])).toEqual([
      ['2026-12-27T06:15:00-07:00', '2026-12-27T06:30:00-07:00'],
      ['2026-12-27T19:00:00-07:00', '2026-12-27T19:20:00-07:00'],
    ]);
    expect(creates(calls)[0]).toMatchObject({ entity_id: 'calendar.recirc_preheat', summary: 'Preheat hot water' });
    expect(creates(calls)[0].description).toBe('[learned:recirc] mode=shadow model=tsb@v1 p=0.80');

    const plan = calls.find((c) => c.method === 'PUT')!;
    expect(JSON.parse(plan.body!)).toMatchObject({ mode: 'shadow', model: { id: 'tsb', version: 'v1', history_days: 15 } });
    // Local time with the zone's offset, as the learner's contract asks.
    expect(JSON.parse(plan.body!).windows).toEqual([
      { start: '2026-12-27T06:15:00-07:00', end: '2026-12-27T06:30:00-07:00', probability: 0.8 },
      { start: '2026-12-27T19:00:00-07:00', end: '2026-12-27T19:20:00-07:00', probability: 0.5 },
    ]);

    // Nothing is pressed, ever: no service call besides calendar.create_event.
    expect(calls.filter((c) => c.url.includes('/api/services/') && !c.url.endsWith('/calendar/create_event'))).toEqual([]);
    expect(posts).toEqual([]);

    const state = readStore().learned!.recirc;
    expect(state.lastScore).toMatchObject({ date: '2026-12-26', hits: 7, draws: 10 });
    const status = renderLearnedStatus([navienRecirc], readStore(), NOW)[0];
    expect(status).toContain('(shadow)');
    expect(status).toContain('today: 06:15–06:30, 19:00–19:20');
  });

  it('reports a live automation that is on in shadow mode, once', async () => {
    automationState = 'on';
    routes();
    await runNightly([navienRecirc], deps());
    await runNightly([navienRecirc], deps());
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatch(/automation.recirc_preheat_from_calendar is ON but the mode is shadow/);
  });

  it('reports a live mode with the automation off', async () => {
    process.env.LEARNED_RECIRC_MODE = 'live';
    const calls = routes();
    await runNightly([navienRecirc], deps());
    expect(posts[0]).toMatch(/mode is live but automation.recirc_preheat_from_calendar is off/);
    expect(creates(calls)[0].description).toContain('mode=live');
  });

  it('writes nothing when the model is not ready, and nothing to score is fine', async () => {
    const calls = routes({
      windows: () => json({ error: 'not_ready' }, 404),
      score: () => json({ error: 'no plan' }, 409),
    });
    const [r] = await runNightly([navienRecirc], deps());
    expect(r.problem).toBeUndefined();
    expect(r.outcome).toContain('model not ready');
    expect(creates(calls)).toEqual([]);
    expect(ws).not.toHaveBeenCalled();
  });

  it('posts a failure when the learner breaks, and still plans', async () => {
    const calls = routes({ score: () => json({ error: 'boom' }, 500) });
    const [r] = await runNightly([navienRecirc], deps());
    expect(r.outcome).toMatch(/^failed: scoring 2026-12-26 failed/);
    expect(posts[0]).toMatch(/Hot water preheat .*scoring 2026-12-26 failed: learner answered 500/);
    expect(creates(calls)).toHaveLength(2);
  });

  it('skips quietly when it is not set up or off', async () => {
    mockFetch([]);
    delete process.env.LEARNER_URL;
    const [a] = await runNightly([navienRecirc], { now: NOW, post: deps().post });
    expect(a.outcome).toMatch(/not set up \(needs HA_AUTOMATION_TOKEN, LEARNER_URL\)/);
    process.env.LEARNED_RECIRC_MODE = 'off';
    const [b] = await runNightly([navienRecirc], deps());
    expect(b.outcome).toBe('off');
    expect(posts).toEqual([]);
  });
});

describe('weekly report', () => {
  it('posts the scorecard with last week for comparison', async () => {
    mockFetch([
      {
        match: `${LEARNER}/v1/use-cases/recirc/scores?from=2026-12-20&to=2026-12-26`,
        respond: () => json({ scores: [score('2026-12-25'), score('2026-12-26', { hits: 9, draws: 10, misses: 1 })] }),
      },
      { match: `${LEARNER}/v1/use-cases/recirc/scores?from=2026-12-13&to=2026-12-19`, respond: () => json({ scores: [score('2026-12-19', { hits: 5 })] }) },
    ]);
    const [text] = await runWeekly([navienRecirc], deps());
    expect(posts).toEqual([text]);
    expect(text).toContain('week 2026-12-20 → 2026-12-26 (shadow)');
    expect(text).toContain('Hit rate 80% (last week 50%): 16 of 20 cold-start draws were covered by a window');
    expect(text).toContain('Misses 4 · 💤 wasted windows 2 of 8 · 2 day(s) scored');
    expect(text).toContain('recirculation 80 min · burner 180 min · gas 1.00 CCF');
    expect(text).toContain('A "nobody home" rule (not applied) would have skipped 2 window(s): 2 fewer wasted, 0 hit(s) lost');
    expect(text).toContain('Shadow mode');
  });
});

describe('schedules', () => {
  it('runs nightly at 10:00 UTC and weekly on Sunday 16:00 UTC', () => {
    expect(learnedSchedulesWorkflow.getScheduleConfigs()).toEqual([
      expect.objectContaining({ id: 'learned-nightly', cron: '0 10 * * *', timezone: 'UTC', inputData: { job: 'nightly' } }),
      expect.objectContaining({ id: 'learned-weekly', cron: '0 16 * * 0', timezone: 'UTC', inputData: { job: 'weekly' } }),
    ]);
    expect(LEARNED_SCHEDULES_CONFIG.every((s) => s.timezone === 'UTC')).toBe(true);
  });
});
