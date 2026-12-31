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
  /** Mastra workflow id that handles this agent's wakes (each wake is a one-off Mastra schedule for it). */
  workflowId: string;
  /** LLM calls allowed per UTC day. Sense-only wakes (no LLM) don't count. */
  llmWakesPerDay: number;
  /** Shortest delay for a rule-scheduled (sense-only) wake. */
  senseMinDelayMin: number;
  /** Shortest delay the model may ask for. */
  llmMinDelayMin: number;
  /** Longest delay anyone may ask for. */
  maxDelayMin: number;
  /** Monitors: minutes between routine sense checks. */
  cadenceMin?: number;
  /** Optional spend cap for this agent alone, per UTC day (inside the global cap). */
  budgetUsdPerDay?: number;
  /** One line for /agents and the presence message. */
  watches?: string;
}

export type AgentId =
  | 'post-update-watchdog'
  | 'tower-sentinel'
  | 'media-doctor'
  | 'network-watcher'
  | 'backup-verifier'
  | 'ha-experiment';

/** Agents run by the generic monitor runner (src/autonomy/monitor.ts). */
export const MONITOR_WORKFLOW_ID = 'monitor-agents-workflow';

export const AGENTS: Record<AgentId, AgentLimits> = {
  'post-update-watchdog': {
    label: 'Post-update watchdog',
    workflowId: 'post-update-watchdog-workflow',
    llmWakesPerDay: 12,
    senseMinDelayMin: 5,
    llmMinDelayMin: 15,
    maxDelayMin: 6 * 60,
    watches: 'containers for an hour after they are updated, and ones left off',
  },
  'tower-sentinel': {
    label: 'Tower sentinel',
    workflowId: MONITOR_WORKFLOW_ID,
    llmWakesPerDay: 10,
    senseMinDelayMin: 5,
    llmMinDelayMin: 15,
    maxDelayMin: 6 * 60,
    cadenceMin: 15,
    watches: 'array, disks, parity, cache fill, UPS, Unraid notifications',
  },
  'media-doctor': {
    label: 'Media pipeline doctor',
    workflowId: MONITOR_WORKFLOW_ID,
    llmWakesPerDay: 6,
    senseMinDelayMin: 5,
    llmMinDelayMin: 15,
    maxDelayMin: 6 * 60,
    cadenceMin: 30,
    watches: 'Radarr/Sonarr health and queue, Jellyfin errors',
  },
  'network-watcher': {
    label: 'Network watcher',
    workflowId: MONITOR_WORKFLOW_ID,
    llmWakesPerDay: 6,
    senseMinDelayMin: 5,
    llmMinDelayMin: 15,
    maxDelayMin: 6 * 60,
    cadenceMin: 15,
    watches: 'UniFi devices offline, new clients',
  },
  'backup-verifier': {
    label: 'Backup verifier',
    workflowId: MONITOR_WORKFLOW_ID,
    // Rules only: the alert text is written by code.
    llmWakesPerDay: 0,
    senseMinDelayMin: 30,
    llmMinDelayMin: 60,
    maxDelayMin: 24 * 60,
    cadenceMin: 6 * 60,
    watches: 'appdata backups exist and are recent',
  },
  'ha-experiment': {
    label: 'Home Assistant (experiment)',
    workflowId: MONITOR_WORKFLOW_ID,
    llmWakesPerDay: 3,
    senseMinDelayMin: 15,
    llmMinDelayMin: 30,
    maxDelayMin: 12 * 60,
    cadenceMin: 60,
    budgetUsdPerDay: 0.1,
    watches: 'newly unavailable entities, broken automations, low batteries, locks open at night',
  },
};

export const AGENT_IDS = Object.keys(AGENTS) as AgentId[];

export const MONITOR_IDS = AGENT_IDS.filter((id) => AGENTS[id].workflowId === MONITOR_WORKFLOW_ID);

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
  'openai/gpt-6.1-terra': { input: 1.0, output: 5.0 },
  'openai/gpt-5.2': { input: 1.75, output: 14.0 },
};

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const known = MODEL_PRICES_PER_MTOK[model];
  const price =
    known ??
    Object.values(MODEL_PRICES_PER_MTOK).reduce((a, b) => (b.input + b.output > a.input + a.output ? b : a));
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}
