/**
 * Budgets, the spend log and the kill switch.
 *
 *   - checkLlmBudget() runs before every LLM call. It says no when the agent is
 *     paused, has used its LLM wakes for today, or all agents together have hit
 *     the daily dollar cap.
 *   - recordLlmRun() runs after every LLM call. It estimates the cost from the
 *     token usage, adds it to today's totals, writes a line to the run log
 *     (logs/agent-runs.log) and, the first time the daily cap is crossed, posts
 *     one alert to Discord.
 */
import { resolve } from 'node:path';
import { postMessage } from '../utils/discord-bot';
import { appendLogLine, dataDir, type Field } from '../utils/update-log';
import { AGENTS, dailyBudgetUsd, estimateCostUsd, type AgentId } from './config';
import { agentState, globalToday, readStore, updateStore } from './state';

export function agentRunsLogPath(): string {
  return process.env.AGENT_RUNS_LOG_PATH ?? resolve(dataDir(), 'logs', 'agent-runs.log');
}

/** Log an agent event to stdout and logs/agent-runs.log. Never throws. */
export function agentLog(event: string, fields: Record<string, Field> = {}): void {
  appendLogLine(agentRunsLogPath(), 'agents', event, fields);
}

export type BudgetCheck = { ok: true; llmWakesLeft: number } | { ok: false; reason: string; llmWakesLeft: number };

export function checkLlmBudget(agent: AgentId, now = new Date()): BudgetCheck {
  const store = readStore();
  const state = agentState(store, agent, now);
  const spent = globalToday(store, now).spendUsd;
  const left = Math.max(0, AGENTS[agent].llmWakesPerDay - state.today.llmWakes);
  if (state.paused) return { ok: false, reason: 'paused', llmWakesLeft: left };
  if (spent >= dailyBudgetUsd()) {
    return { ok: false, reason: `daily budget of $${dailyBudgetUsd().toFixed(2)} used`, llmWakesLeft: left };
  }
  const own = AGENTS[agent].budgetUsdPerDay;
  if (own !== undefined && state.today.spendUsd >= own) {
    return { ok: false, reason: `its own budget of $${own.toFixed(2)} used`, llmWakesLeft: left };
  }
  if (left === 0) return { ok: false, reason: `used all ${AGENTS[agent].llmWakesPerDay} LLM wakes today`, llmWakesLeft: 0 };
  return { ok: true, llmWakesLeft: left };
}

export interface LlmRun {
  agent: AgentId;
  model: string;
  inputTokens: number;
  outputTokens: number;
  trigger: string;
  outcome: string;
}

/** Record one LLM call. Returns its estimated cost in USD. */
export async function recordLlmRun(run: LlmRun, now = new Date()): Promise<number> {
  const cost = estimateCostUsd(run.model, run.inputTokens, run.outputTokens);
  const cap = dailyBudgetUsd();

  const crossed = updateStore((store) => {
    const state = agentState(store, run.agent, now);
    const today = globalToday(store, now);
    state.today.llmWakes += 1;
    state.today.spendUsd += cost;
    const before = today.spendUsd;
    today.spendUsd += cost;
    if (before < cap && today.spendUsd >= cap && store.global.budgetAlertSentFor !== today.day) {
      store.global.budgetAlertSentFor = today.day;
      return today.spendUsd;
    }
    return null;
  });

  agentLog('llm.run', {
    agent: run.agent,
    model: run.model,
    trigger: run.trigger,
    outcome: run.outcome,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    usd: Number(cost.toFixed(5)),
  });

  if (crossed !== null) {
    agentLog('budget.exhausted', { spentUsd: Number(crossed.toFixed(4)), capUsd: cap });
    await postAlert(
      `🛑 **Agent budget used for today**: ~$${crossed.toFixed(2)} of $${cap.toFixed(2)}. ` +
        'Agents keep watching with rules only (no LLM) until 00:00 UTC. ' +
        'Raise `AGENT_DAILY_BUDGET_USD` if this is expected.',
    );
  }
  return cost;
}

export function setPaused(agent: AgentId, paused: boolean): void {
  updateStore((store) => {
    agentState(store, agent).paused = paused;
  });
  agentLog(paused ? 'agent.paused' : 'agent.resumed', { agent });
}

export function isPaused(agent: AgentId): boolean {
  return agentState(readStore(), agent).paused;
}

/** Post a plain message to the agents' channel. Never throws. */
export async function postAlert(content: string, extra: object = {}): Promise<void> {
  const channel = process.env.DISCORD_CHANNEL_ID;
  if (!channel) return;
  try {
    await postMessage(channel, { content, ...extra });
  } catch (err) {
    agentLog('discord.failed', { error: err instanceof Error ? err.message : String(err) });
  }
}
