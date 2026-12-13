/**
 * Budgets, spend log and kill switch for the event-driven agents.
 */
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkLlmBudget, recordLlmRun, setPaused } from '../../src/autonomy/budget';
import { AGENTS, estimateCostUsd } from '../../src/autonomy/config';
import { agentStatePath, readStore } from '../../src/autonomy/state';
import { json, mockFetch } from '../helpers/fetch-mock';

const AGENT = 'post-update-watchdog' as const;
const run = (inputTokens: number, outputTokens: number) => ({
  agent: AGENT,
  model: 'openai/gpt-6.1-terra',
  inputTokens,
  outputTokens,
  trigger: 'test',
  outcome: 'ok',
});

beforeEach(() => rmSync(agentStatePath(), { force: true }));
afterEach(() => rmSync(agentStatePath(), { force: true }));

describe('estimateCostUsd', () => {
  it('prices known models per million tokens', () => {
    expect(estimateCostUsd('openai/gpt-6.1-terra', 1_000_000, 0)).toBeCloseTo(1);
    expect(estimateCostUsd('openai/gpt-6.1-terra', 0, 1_000_000)).toBeCloseTo(5);
  });

  it('charges an unknown model at the most expensive known rate', () => {
    expect(estimateCostUsd('openai/new-model', 1_000_000, 1_000_000)).toBeCloseTo(
      estimateCostUsd('openai/gpt-5.2', 1_000_000, 1_000_000),
    );
  });
});

describe('checkLlmBudget', () => {
  it('allows calls until the agent has used its LLM wakes for the day', async () => {
    const cap = AGENTS[AGENT].llmWakesPerDay;
    for (let i = 0; i < cap; i++) {
      expect(checkLlmBudget(AGENT).ok).toBe(true);
      await recordLlmRun(run(10, 10));
    }
    const check = checkLlmBudget(AGENT);
    expect(check).toMatchObject({ ok: false, llmWakesLeft: 0 });
  });

  it('resets the counters on a new UTC day', async () => {
    const day1 = new Date('2026-12-01T23:00:00Z');
    const day2 = new Date('2026-12-02T00:30:00Z');
    for (let i = 0; i < AGENTS[AGENT].llmWakesPerDay; i++) await recordLlmRun(run(10, 10), day1);
    expect(checkLlmBudget(AGENT, day1).ok).toBe(false);
    expect(checkLlmBudget(AGENT, day2)).toMatchObject({ ok: true, llmWakesLeft: AGENTS[AGENT].llmWakesPerDay });
  });

  it('says no while the agent is paused', () => {
    setPaused(AGENT, true);
    expect(checkLlmBudget(AGENT)).toMatchObject({ ok: false, reason: 'paused' });
    setPaused(AGENT, false);
    expect(checkLlmBudget(AGENT).ok).toBe(true);
  });
});

describe('recordLlmRun and the daily cap', () => {
  it('adds the cost to today, stops LLM calls at the cap and alerts Discord once', async () => {
    vi.stubEnv('AGENT_DAILY_BUDGET_USD', '0.01');
    const calls = mockFetch([
      { method: 'POST', match: /discord\.com\/api\/v10\/channels\/test-channel\/messages$/, respond: () => json({ id: 'm1' }) },
    ]);

    // 1600 output tokens of gpt-6.1-terra ≈ $0.008: under the cap.
    await recordLlmRun(run(0, 1600));
    expect(checkLlmBudget(AGENT).ok).toBe(true);
    expect(calls).toHaveLength(0);

    // Crosses $0.01.
    await recordLlmRun(run(0, 1600));
    expect(checkLlmBudget(AGENT)).toMatchObject({ ok: false });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0].body!).content).toMatch(/budget used for today/i);

    // Already over: no second alert.
    await recordLlmRun(run(0, 1600));
    expect(calls).toHaveLength(1);

    const store = readStore();
    expect(store.global.today.spendUsd).toBeCloseTo(0.024);
    expect(store.agents[AGENT]?.today.llmWakes).toBe(3);
  });
});
