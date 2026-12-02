/**
 * Limits for the event-driven agents ("cheap senses, expensive brain").
 * See docs/design-event-driven-agents.md.
 *
 * Every limit here is enforced in code. The model can ask for anything; it
 * gets what these numbers allow.
 */

export interface AgentLimits {
  /** Shown in Discord. */
  label: string;
  /** Mastra workflow id that handles this agent's wakes (Inngest event `workflow.<id>`). */
  workflowId: string;
  /** LLM calls allowed per UTC day. Sense-only wakes (no LLM) don't count. */
  llmWakesPerDay: number;
  /** Shortest delay for a rule-scheduled (sense-only) wake. */
  senseMinDelayMin: number;
  /** Shortest delay the model may ask for. */
  llmMinDelayMin: number;
  /** Longest delay anyone may ask for. */
  maxDelayMin: number;
}

export type AgentId = 'post-update-watchdog';

export const AGENTS: Record<AgentId, AgentLimits> = {
  'post-update-watchdog': {
    label: 'Post-update watchdog',
    workflowId: 'post-update-watchdog-workflow',
    llmWakesPerDay: 12,
    senseMinDelayMin: 5,
    llmMinDelayMin: 15,
    maxDelayMin: 6 * 60,
  },
};

export const AGENT_IDS = Object.keys(AGENTS) as AgentId[];

export function isAgentId(id: string): id is AgentId {
  return id in AGENTS;
}

/** Spend cap for all agents together, per UTC day. Hitting it stops LLM calls until tomorrow. */
export function dailyBudgetUsd(): number {
  const raw = process.env.AGENT_DAILY_BUDGET_USD;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : 1;
}

/**
 * USD per million tokens, used to estimate spend from each run's token usage.
 * Keep these in line with https://openai.com/api/pricing (estimates only; the
 * OpenAI dashboard is the source of truth). An unknown model is charged at the
 * most expensive known rate, so a new model can only over-count.
 */
export const MODEL_PRICES_PER_MTOK: Record<string, { input: number; output: number }> = {
  'openai/gpt-5-mini': { input: 0.25, output: 2.0 },
  'openai/gpt-5.2': { input: 1.75, output: 14.0 },
};

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const known = MODEL_PRICES_PER_MTOK[model];
  const price =
    known ??
    Object.values(MODEL_PRICES_PER_MTOK).reduce((a, b) => (b.input + b.output > a.input + a.output ? b : a));
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}
