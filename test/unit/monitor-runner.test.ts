/**
 * The generic monitor runner: senses → dedupe → brain or rules → next wake.
 * Uses a fake monitor (Tower sentinel's limits) and a fake brain.
 */
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPaused } from '../../src/autonomy/budget';
import { AGENTS } from '../../src/autonomy/config';
import {
  MONITOR_HEARTBEAT_KEY,
  monitorKey,
  runMonitorWake,
  type Finding,
  type MonitorBrainOutput,
  type MonitorDef,
  type MonitorThink,
} from '../../src/autonomy/monitor';
import { addHomeNote, addIgnore } from '../../src/autonomy/ignores';
import { setWakeSender, type WakeEvent } from '../../src/autonomy/schedule';
import { agentStatePath, readStore } from '../../src/autonomy/state';
import { json, mockFetch, type RecordedCall } from '../helpers/fetch-mock';

const AGENT = 'tower-sentinel' as const;
const T0 = Date.parse('2026-12-02T12:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000);

let sent: WakeEvent[];
let calls: RecordedCall[];
let findings: Finding[];
let missing: string | null;
let senseError: Error | null;

const fakeMonitor: MonitorDef = {
  agent: AGENT,
  missingConfig: () => missing,
  async sense({ memory }) {
    if (senseError) throw senseError;
    memory.runs = ((memory.runs as number) ?? 0) + 1;
    return { findings, context: ['ctx line'] };
  },
  brainHint: 'test hint',
};
const monitors = { [AGENT]: fakeMonitor };

const disk3: Finding = { id: 'disk3:errors:5', severity: 'alert', title: 'disk3 has new I/O errors', detail: '0 → 5' };
const hot: Finding = { id: 'disk1:temp', severity: 'warn', title: 'disk1 is running hot', detail: '51 °C' };

function brain(output: Partial<MonitorBrainOutput>) {
  return vi.fn<MonitorThink>(async () => ({
    output: { alert: true, title: 'Disk trouble', summary: 'disk3 is failing.', advice: 'Replace disk3.', nextCheckMinutes: null, reason: 'errors', ...output },
    model: 'openai/gpt-6.1-terra',
    inputTokens: 2000,
    outputTokens: 500,
  }));
}

/** Arm the agent like the heartbeat does, then fire its current wake at `min`. */
async function fire(min: number, think: MonitorThink) {
  const wake = [...sent].reverse().find((e) => e.inputData.key === monitorKey(AGENT));
  if (!wake) throw new Error('no wake scheduled');
  return runMonitorWake(wake.inputData, { think, monitors, now: () => at(min) });
}

const posts = () => calls.filter((c) => c.url.includes('discord.com')).map((c) => JSON.parse(c.body!));

beforeEach(async () => {
  rmSync(agentStatePath(), { force: true });
  sent = [];
  setWakeSender(async (e) => {
    sent.push(e);
  });
  findings = [];
  missing = null;
  senseError = null;
  calls = mockFetch([
    { method: 'POST', match: /discord\.com\/api\/v10\/channels\/test-channel\/messages$/, respond: () => json({ id: 'm1' }) },
  ]);
  await runMonitorWake({ key: MONITOR_HEARTBEAT_KEY, wakeId: '' }, { think: brain({}), monitors, now: () => at(0) });
});

afterEach(() => {
  setWakeSender(null);
  rmSync(agentStatePath(), { force: true });
});

describe('monitor runner', () => {
  it('heartbeat arms every monitor that has no pending wake, and only those given', () => {
    expect(sent.map((e) => e.inputData.key)).toEqual([monitorKey(AGENT)]);
    expect(sent[0].workflowId).toBe('monitor-agents-workflow');
    expect(sent[0].runAt).toBe(at(AGENTS[AGENT].senseMinDelayMin).getTime());
  });

  it('is quiet when there is nothing, and schedules the next routine check', async () => {
    const think = brain({});
    expect(await fire(5, think)).toBe('quiet');
    expect(think).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(0);
    expect(sent[sent.length - 1].runAt).toBe(at(5 + AGENTS[AGENT].cadenceMin!).getTime());
    expect(readStore().monitors[AGENT]).toMatchObject({ lastOutcome: 'all clear', memory: { runs: 1 } });
  });

  it('asks the brain about new findings, posts its alert, and does not repeat it next check', async () => {
    findings = [disk3, hot];
    const think = brain({});
    expect(await fire(5, think)).toBe('brain-alert');
    expect(think.mock.calls[0][0]).toMatch(/test hint[\s\S]*disk3 has new I\/O errors[\s\S]*ctx line/);
    const [post] = posts();
    expect(post.embeds[0].title).toBe('Tower sentinel: Disk trouble');
    expect(post.embeds[0].description).toMatch(/disk3 is failing[\s\S]*disk1 is running hot/);

    expect(await fire(20, think)).toBe('quiet');
    expect(think).toHaveBeenCalledOnce();
    expect(posts()).toHaveLength(1);
  });

  it('drops findings the owner told it to ignore, before the brain sees them', async () => {
    addIgnore({ agent: AGENT, pattern: 'disk1:*', reason: 'known' }, at(0));
    findings = [disk3, hot];
    const think = brain({});
    expect(await fire(5, think)).toBe('brain-alert');
    expect(think.mock.calls[0][0]).not.toMatch(/disk1/);
    expect(posts()[0].embeds[0].description).not.toMatch(/disk1/);
    expect(Object.keys(readStore().monitors[AGENT]!.seen)).toEqual([disk3.id]);

    findings = [hot];
    expect(await fire(20, think)).toBe('quiet');
    expect(readStore().monitors[AGENT]?.lastOutcome).toBe('all clear');
  });

  it('reports a "once" finding a single time while it stays, others again after a day', async () => {
    findings = [{ ...disk3, once: true }, hot];
    const think = brain({});
    await fire(5, think);
    expect(await fire(25 * 60, think)).toBe('brain-alert');
    expect(think.mock.calls[1][0]).toMatch(/New findings:\n- \[warn\] disk1 is running hot[\s\S]*Still present, already reported:\n- disk3/);
  });

  it("gives the brain the owner's home notes", async () => {
    addHomeNote({ text: 'Disk 3 is an old spare.' }, at(0));
    findings = [disk3];
    const think = brain({});
    await fire(5, think);
    expect(think.mock.calls[0][0]).toMatch(/notes about the home[\s\S]*Disk 3 is an old spare/);
  });

  it('treats a finding that went away and came back as new', async () => {
    findings = [disk3];
    const think = brain({});
    await fire(5, think);
    findings = [];
    await fire(20, think);
    findings = [disk3];
    expect(await fire(35, think)).toBe('brain-alert');
    expect(think).toHaveBeenCalledTimes(2);
  });

  it('lets the brain decide something is noise: nothing posted, not asked again', async () => {
    findings = [hot];
    const think = brain({ alert: false, reason: 'normal during parity check' });
    expect(await fire(5, think)).toBe('brain-quiet');
    expect(posts()).toHaveLength(0);
    expect(await fire(20, think)).toBe('quiet');
    expect(think).toHaveBeenCalledOnce();
    expect(readStore().monitors[AGENT]?.notes?.[0]).toMatch(/let go: .*normal during parity check/);
  });

  it('tells the owner when the LLM is down, next to the rule alert, and when it is back', async () => {
    findings = [disk3];
    const down = vi.fn<MonitorThink>(async () => {
      throw new Error('The model `gpt-x` has been deprecated, learn more here');
    });
    expect(await fire(5, down)).toBe('rule-alert');
    expect(posts().map((p) => p.content).filter(Boolean)).toEqual([expect.stringMatching(/LLM not working[\s\S]*deprecated/)]);
    expect(posts().some((p) => p.embeds?.[0].title.includes('needs a look'))).toBe(true);

    findings = [hot];
    expect(await fire(20, brain({}))).toBe('brain-alert');
    expect(posts().map((p) => p.content).filter(Boolean)[1]).toMatch(/LLM working again/);
  });

  it('matches an ignore against a finding\'s aliases', async () => {
    addIgnore({ agent: AGENT, pattern: 'temp:first disk', reason: 'known' }, at(0));
    findings = [{ ...hot, aliases: ['temp:First disk'] }];
    expect(await fire(5, brain({}))).toBe('quiet');
  });

  it("uses the brain's next-check request, clamped", async () => {
    findings = [disk3];
    await fire(5, brain({ nextCheckMinutes: 2 }));
    expect(sent[sent.length - 1].runAt).toBe(at(5 + AGENTS[AGENT].llmMinDelayMin).getTime());
  });

  it('posts a rules-only alert when the budget is spent', async () => {
    vi.stubEnv('AGENT_DAILY_BUDGET_USD', '0');
    findings = [disk3];
    const think = brain({});
    expect(await fire(5, think)).toBe('rule-alert');
    expect(think).not.toHaveBeenCalled();
    const [post] = posts();
    expect(post.embeds[0].description).toContain('disk3 has new I/O errors');
    expect(post.embeds[0].footer.text).toMatch(/rules only: daily budget/);
  });

  it('falls back to rules when the LLM call fails', async () => {
    findings = [disk3];
    const think = vi.fn<MonitorThink>(async () => {
      throw new Error('openai 500');
    });
    expect(await fire(5, think)).toBe('rule-alert');
    expect(posts()[0].embeds[0].footer.text).toMatch(/LLM call failed/);
  });

  it('reports "not set up" and checks again much later when config is missing', async () => {
    missing = 'UNRAID_API_URL';
    expect(await fire(5, brain({}))).toBe('not-configured');
    expect(readStore().monitors[AGENT]?.notConfigured).toBe('UNRAID_API_URL');
    expect(sent[sent.length - 1].runAt).toBe(at(5 + AGENTS[AGENT].maxDelayMin).getTime());
  });

  it('heartbeat wakes a "not set up" monitor as soon as its config appears', async () => {
    missing = 'UNRAID_API_URL';
    await fire(5, brain({}));
    const waiting = sent[sent.length - 1];
    expect(waiting.runAt).toBe(at(5 + AGENTS[AGENT].maxDelayMin).getTime());

    // Still missing: the heartbeat leaves the long wake alone.
    await runMonitorWake({ key: MONITOR_HEARTBEAT_KEY, wakeId: '' }, { think: brain({}), monitors, now: () => at(30) });
    expect(sent[sent.length - 1]).toBe(waiting);

    // Config added (env set, container recreated): look within minutes, not hours.
    missing = null;
    await runMonitorWake({ key: MONITOR_HEARTBEAT_KEY, wakeId: '' }, { think: brain({}), monitors, now: () => at(60) });
    expect(sent[sent.length - 1].runAt).toBe(at(60 + AGENTS[AGENT].senseMinDelayMin).getTime());
    expect(await fire(65, brain({}))).toBe('quiet');
    expect(readStore().monitors[AGENT]?.notConfigured).toBeUndefined();
  });

  it("records a sense error as \"couldn't check\" without alerting", async () => {
    senseError = new Error('Unraid API 502');
    expect(await fire(5, brain({}))).toBe('sense-error');
    expect(posts()).toHaveLength(0);
    expect(readStore().monitors[AGENT]?.lastOutcome).toBe("couldn't check: Unraid API 502");
  });

  it('does nothing while paused, and the heartbeat skips it', async () => {
    setPaused(AGENT, true);
    expect(await fire(5, brain({}))).toBe('paused');
    const before = sent.length;
    await runMonitorWake({ key: MONITOR_HEARTBEAT_KEY, wakeId: '' }, { think: brain({}), monitors, now: () => at(60) });
    expect(sent).toHaveLength(before);
    setPaused(AGENT, false);
  });

  it('ignores a stale wake', async () => {
    const old = sent[0].inputData;
    await fire(5, brain({}));
    expect(await runMonitorWake(old, { think: brain({}), monitors, now: () => at(6) })).toBe('stale');
  });
});
