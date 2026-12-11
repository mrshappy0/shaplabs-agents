/**
 * Schedule wiring on Mastra's built-in scheduler, against a real Mastra
 * instance and real LibSQL storage (in memory). Nothing is fired: the tests
 * check the rows the scheduler would act on.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { DAILY_CHECK_SCHEDULE, dockerCronWorkflow } from '../../src/mastra/workflows/docker-cron-workflow';
import {
  WATCHDOG_HEARTBEAT_SCHEDULE,
  postUpdateWatchdogWorkflow,
} from '../../src/mastra/workflows/post-update-watchdog-workflow';
import { MONITOR_HEARTBEAT_SCHEDULE, monitorAgentsWorkflow } from '../../src/mastra/workflows/monitor-agents-workflow';
import { HEARTBEAT_KEY } from '../../src/autonomy/watchdog';
import { MONITOR_HEARTBEAT_KEY } from '../../src/autonomy/monitor';
import { createScheduleSender, wakeScheduleId } from '../../src/autonomy/schedule';

let mastra: Mastra;
let storage: LibSQLStore;

beforeEach(async () => {
  storage = new LibSQLStore({ id: `schedules-test-${Math.random()}`, url: 'file::memory:' });
  mastra = new Mastra({
    workflows: { dockerCronWorkflow, postUpdateWatchdogWorkflow, monitorAgentsWorkflow },
    storage,
    logger: false,
  });
});

afterEach(async () => {
  await mastra.stopWorkers?.();
});

async function registerDeclared() {
  await storage.init();
  const store = await storage.getStore('schedules');
  if (!store) throw new Error('LibSQL has no schedules store');
  await mastra.registerDeclarativeSchedules(store);
  return store;
}

describe('declared schedules', () => {
  it('runs the daily check at 18:00 UTC, straight into the check workflow (no agent)', () => {
    expect(dockerCronWorkflow.getScheduleConfigs()).toEqual([
      expect.objectContaining({ cron: '0 18 * * *', timezone: 'UTC', inputData: {} }),
    ]);
    expect(DAILY_CHECK_SCHEDULE.timezone).toBe('UTC');
  });

  it('runs both agent heartbeats every 30 minutes with their heartbeat keys', () => {
    expect(postUpdateWatchdogWorkflow.getScheduleConfigs()).toEqual([
      expect.objectContaining({ cron: '*/30 * * * *', timezone: 'UTC', inputData: { key: HEARTBEAT_KEY, wakeId: '' } }),
    ]);
    expect(monitorAgentsWorkflow.getScheduleConfigs()).toEqual([
      expect.objectContaining({
        cron: '*/30 * * * *',
        timezone: 'UTC',
        inputData: { key: MONITOR_HEARTBEAT_KEY, wakeId: '' },
      }),
    ]);
    expect(WATCHDOG_HEARTBEAT_SCHEDULE.inputData.key).toBe(HEARTBEAT_KEY);
    expect(MONITOR_HEARTBEAT_SCHEDULE.inputData.key).toBe(MONITOR_HEARTBEAT_KEY);
  });

  it('keeps the default (in-process) engine: MASTRA_WORKERS is not set', () => {
    expect(process.env.MASTRA_WORKERS).toBeUndefined();
    for (const wf of [dockerCronWorkflow, postUpdateWatchdogWorkflow, monitorAgentsWorkflow]) {
      expect(wf.engineType).not.toBe('evented');
    }
  });

  it('stores one row per schedule in LibSQL, next fire at the right UTC time', async () => {
    const before = Date.now();
    await registerDeclared();
    const rows = await mastra.schedules.list();
    const byWorkflow = Object.fromEntries(rows.map((r) => [r.workflowId, r]));

    expect(Object.keys(byWorkflow).sort()).toEqual([
      'docker-cron-workflow',
      'monitor-agents-workflow',
      'post-update-watchdog-workflow',
    ]);
    const daily = byWorkflow['docker-cron-workflow']!;
    expect(daily).toMatchObject({ id: 'wf_docker-cron-workflow', status: 'active', cron: '0 18 * * *' });
    const next = new Date(daily.nextFireAt);
    expect(next.getUTCHours()).toBe(18);
    expect(next.getUTCMinutes()).toBe(0);
    expect(daily.nextFireAt).toBeGreaterThan(before);
    expect(daily.nextFireAt - before).toBeLessThanOrEqual(24 * 60 * 60_000);
  });

  it('keeps a missed fire due across a restart, so it runs once after boot', async () => {
    const store = await registerDeclared();
    // The container was down at 18:00: the stored next fire is in the past.
    const missed = Date.now() - 5 * 60_000;
    await store.updateSchedule('wf_docker-cron-workflow', { nextFireAt: missed });

    // Boot again with the same config: the row is left alone, still due.
    await registerDeclared();
    const due = await store.listDueSchedules(Date.now(), 100);
    expect(due.map((s) => s.id)).toContain('wf_docker-cron-workflow');
    expect((await mastra.schedules.get('wf_docker-cron-workflow'))?.nextFireAt).toBe(missed);
  });
});

describe('agent wakes as one-off schedules', () => {
  it('creates a one-off run of the agent workflow, and replaces it on reschedule', async () => {
    await registerDeclared();
    const send = createScheduleSender(mastra.schedules);
    const at = Date.now() + 30 * 60_000;

    await send({ workflowId: 'post-update-watchdog-workflow', inputData: { key: 'post-update-watchdog:Radarr_4K.v2', wakeId: 'w1' }, runAt: at });
    await send({ workflowId: 'post-update-watchdog-workflow', inputData: { key: 'post-update-watchdog:Radarr_4K.v2', wakeId: 'w2' }, runAt: at + 60_000 });

    const wakes = (await mastra.schedules.list({ workflowId: 'post-update-watchdog-workflow' })).filter(
      (s) => s.metadata?.kind === 'agent-wake',
    );
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      status: 'active',
      runAt: at + 60_000,
      nextFireAt: at + 60_000,
      inputData: { key: 'post-update-watchdog:Radarr_4K.v2', wakeId: 'w2' },
    });
    expect(wakes[0].id).toBe(wakeScheduleId('post-update-watchdog:Radarr_4K.v2'));
  });

  it('moves a wake that is already due a second ahead (Mastra only takes a future runAt)', async () => {
    const calls: unknown[] = [];
    const send = createScheduleSender(
      {
        delete: async () => {},
        create: async (input) => {
          calls.push(input);
          return { id: input.id ?? '' };
        },
      },
      () => 1_000_000,
    );
    await send({ workflowId: 'monitor-agents-workflow', inputData: { key: 'tower-sentinel:main', wakeId: 'w' }, runAt: 0 });
    expect(calls).toEqual([
      expect.objectContaining({ id: 'schedule_wake-tower-sentinel-main', runAt: 1_001_000, timezone: 'UTC', workflowId: 'monitor-agents-workflow' }),
    ]);
  });
});

describe('wakeScheduleId', () => {
  it('is already in the form Mastra stores, so delete() finds it', () => {
    expect(wakeScheduleId('post-update-watchdog:Radarr_4K')).toBe('schedule_wake-post-update-watchdog-radarr-4k');
    expect(wakeScheduleId('tower-sentinel:main')).toBe('schedule_wake-tower-sentinel-main');
  });
});
