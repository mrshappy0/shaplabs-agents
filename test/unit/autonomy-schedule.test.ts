/**
 * scheduleNextCheck: the model proposes a delay, code clamps it, and each key
 * has at most one live wake.
 */
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setPaused } from '../../src/autonomy/budget';
import { AGENTS } from '../../src/autonomy/config';
import {
  claimWake,
  scheduleNextCheck,
  scheduleSenseCheck,
  setWakeSender,
  type WakeEvent,
} from '../../src/autonomy/schedule';
import { agentStatePath, readStore } from '../../src/autonomy/state';

const AGENT = 'post-update-watchdog' as const;
const limits = AGENTS[AGENT];
const now = new Date('2026-12-02T12:00:00Z');
let sent: WakeEvent[];

beforeEach(() => {
  rmSync(agentStatePath(), { force: true });
  sent = [];
  setWakeSender(async (e) => {
    sent.push(e);
  });
});
afterEach(() => {
  setWakeSender(null);
  rmSync(agentStatePath(), { force: true });
});

describe('scheduleNextCheck', () => {
  it('sends a delayed Inngest event for the agent workflow', async () => {
    const res = await scheduleNextCheck(AGENT, 'k', { delayMinutes: 30, reason: 'r' }, now);
    expect(res).toMatchObject({ accepted: true, delayMinutes: 30, scheduledFor: '2026-12-02T12:30:00.000Z' });
    expect(sent).toEqual([
      {
        name: `workflow.${limits.workflowId}`,
        data: { inputData: { key: 'k', wakeId: expect.any(String) } },
        ts: Date.parse('2026-12-02T12:30:00Z'),
      },
    ]);
  });

  it('clamps a too-soon request up to the minimum (the model can never ask for every minute)', async () => {
    const res = await scheduleNextCheck(AGENT, 'k', { delayMinutes: 1, reason: 'asap' }, now);
    expect(res).toMatchObject({ accepted: true, delayMinutes: limits.llmMinDelayMin, clampedFrom: 1 });
  });

  it('clamps a too-late request down to the maximum', async () => {
    const res = await scheduleNextCheck(AGENT, 'k', { delayMinutes: 100_000, reason: 'later' }, now);
    expect(res).toMatchObject({ delayMinutes: limits.maxDelayMin, clampedFrom: 100_000 });
  });

  it('treats a nonsense delay as the minimum', async () => {
    const res = await scheduleNextCheck(AGENT, 'k', { delayMinutes: Number.NaN, reason: 'x' }, now);
    expect(res.delayMinutes).toBe(limits.llmMinDelayMin);
  });

  it('lets rule-driven sense checks go below the LLM minimum, but not below their own', async () => {
    expect((await scheduleSenseCheck(AGENT, 'k', { delayMinutes: 5, reason: 's' }, now)).delayMinutes).toBe(5);
    expect((await scheduleSenseCheck(AGENT, 'k', { delayMinutes: 0, reason: 's' }, now)).delayMinutes).toBe(
      limits.senseMinDelayMin,
    );
  });

  it('keeps one pending wake per key: a new schedule makes the old wake stale', async () => {
    await scheduleNextCheck(AGENT, 'k', { delayMinutes: 30, reason: 'first' }, now);
    await scheduleNextCheck(AGENT, 'k', { delayMinutes: 60, reason: 'second' }, now);
    const [first, second] = sent.map((e) => e.data.inputData.wakeId);

    expect(Object.keys(readStore().wakes)).toEqual(['k']);
    expect(claimWake('k', first)).toBe(false);
    expect(claimWake('k', second)).toBe(true);
    // A wake runs once.
    expect(claimWake('k', second)).toBe(false);
  });

  it('refuses to schedule for a paused agent', async () => {
    setPaused(AGENT, true);
    const res = await scheduleNextCheck(AGENT, 'k', { delayMinutes: 30, reason: 'r' }, now);
    expect(res).toMatchObject({ accepted: false, note: 'agent is paused' });
    expect(sent).toHaveLength(0);
    setPaused(AGENT, false);
  });

  it('reports a failed send and keeps the pending entry so the heartbeat can re-arm it', async () => {
    setWakeSender(async () => {
      throw new Error('inngest down');
    });
    const res = await scheduleNextCheck(AGENT, 'k', { delayMinutes: 30, reason: 'r' }, now);
    expect(res).toMatchObject({ accepted: false, note: 'send failed: inngest down' });
    expect(readStore().wakes.k).toBeDefined();
  });
});
