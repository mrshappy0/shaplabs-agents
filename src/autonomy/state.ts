/**
 * Runtime state for the event-driven agents: budgets, pause flags, pending
 * wakes and the watchdog's watches.
 *
 * Stored as one JSON file next to discord-pending.json (prod: /data/agent-state.json),
 * like the pending-approval store: small, single process, survives deploys.
 * Override with AGENT_STATE_PATH.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { dataDir } from '../utils/update-log';
import type { AgentId } from './config';
import type { HomeNote, Ignore } from './ignores';

export interface DayUsage {
  /** UTC date, YYYY-MM-DD. */
  day: string;
  llmWakes: number;
  spendUsd: number;
}

export interface AgentState {
  paused: boolean;
  today: DayUsage;
}

export interface PendingWake {
  agent: AgentId;
  wakeId: string;
  /** ISO time the wake is due. */
  at: string;
  reason: string;
}

export interface WatchObservation {
  at: string;
  found: boolean;
  state?: string;
  status?: string;
  imageId?: string;
}

export interface Watch {
  container: string;
  startedAt: string;
  previousImageId?: string;
  newImageId?: string;
  /** Sense checks done so far. */
  checks: number;
  /** LLM calls spent on this watch. */
  llmWakes: number;
  observations: WatchObservation[];
  /** Restarts are counted from here: the update, or the last time the brain looked. */
  sinceAt?: string;
  /** Last thing the brain said, fed back to it next time. */
  lastBrainNote?: string;
  /** Who updated it, when not the bot (see outside-updates.ts). */
  source?: string;
}

/** The image a container ran when last seen (see outside-updates.ts). */
export interface KnownImage {
  imageId: string;
  running: boolean;
  /** The bot is updating it: leave it alone until this time. */
  botUntil?: string;
}

/** A finding a monitor already reported (or chose not to), so it isn't reported again every check. */
export interface SeenFinding {
  firstAt: string;
  /** Last time it was alerted or deliberately suppressed. */
  handledAt: string;
  title: string;
  aliases?: string[];
}

export interface MonitorState {
  /** Agent-specific baselines (known clients, error counts, samples...). */
  memory: Record<string, unknown>;
  seen: Record<string, SeenFinding>;
  lastRunAt?: string;
  lastOutcome?: string;
  /** Set when the agent's env vars are missing. */
  notConfigured?: string;
  /** Short notes on recent alerts, fed back to the brain. */
  notes?: string[];
}

export interface AgentStore {
  global: { today: Omit<DayUsage, 'llmWakes'>; budgetAlertSentFor?: string };
  agents: Partial<Record<AgentId, AgentState>>;
  /** At most one pending wake per key. A wake whose id doesn't match is stale and ignored. */
  wakes: Record<string, PendingWake>;
  watches: Record<string, Watch>;
  monitors: Partial<Record<AgentId, MonitorState>>;
  presence?: { channelId: string; messageId: string };
  /** Things the owner told the agents to ignore (see ignores.ts). */
  ignores?: Ignore[];
  /** Notes about the home the owner gave the agents (see ignores.ts). */
  homeNotes?: HomeNote[];
  /** Learned schedules (src/learned/), by use case id: last nightly run, today's plan, last score. */
  learned?: Record<string, LearnedRunState>;
  /** Models whose calls are failing now, by model (see llm-health.ts). */
  llmProblems?: Record<string, LlmProblem>;
  /** The image each container ran when last seen, to notice updates made outside the bot. */
  images?: Record<string, KnownImage>;
  /** Containers that are off: since when the bot has seen it, and the last reminder (see stopped-containers.ts). */
  stopped?: Record<string, { since: string; remindedAt?: string }>;
}

export interface LlmProblem {
  since: string;
  /** Failures in a row. */
  failures: number;
  error: string;
  /** Last time the owner was told. */
  alertedAt?: string;
  /** Only the model check failed so far, not a real call. */
  fromCheck?: boolean;
}

export interface LearnedRunState {
  mode: string;
  lastRunAt?: string;
  lastOutcome?: string;
  /** Set when the use case's env vars are missing. */
  notConfigured?: string;
  /** Today's plan as written to the calendar (local date, ISO windows). */
  plan?: { date: string; model: string; windows: Array<{ start: string; end: string; probability?: number }> };
  lastScore?: { date: string; hits: number; misses: number; wastedWindows: number; draws: number; hitRate: number | null };
  /** A mismatch between the mode and HA (e.g. the live automation is on in shadow mode). */
  warning?: string;
}

export function agentStatePath(): string {
  return process.env.AGENT_STATE_PATH ?? resolve(dataDir(), 'agent-state.json');
}

export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function empty(): AgentStore {
  return { global: { today: { day: utcDay(), spendUsd: 0 } }, agents: {}, wakes: {}, watches: {}, monitors: {} };
}

export function readStore(): AgentStore {
  const path = agentStatePath();
  if (!existsSync(path)) return empty();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AgentStore>;
    return { ...empty(), ...parsed };
  } catch {
    // A corrupt file must not stop the agents; start clean (budgets reset to 0
    // for today, which the global cap still bounds).
    return empty();
  }
}

export function writeStore(store: AgentStore): void {
  const path = agentStatePath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2));
  renameSync(tmp, path);
}

/** Read, change, write. Synchronous, so two callers in this process can't interleave. */
export function updateStore<T>(fn: (store: AgentStore) => T): T {
  const store = readStore();
  const result = fn(store);
  writeStore(store);
  return result;
}

/** An agent's state with today's counters rolled over if the day changed. */
export function agentState(store: AgentStore, agent: AgentId, now = new Date()): AgentState {
  const day = utcDay(now);
  const current = store.agents[agent] ?? { paused: false, today: { day, llmWakes: 0, spendUsd: 0 } };
  if (current.today.day !== day) current.today = { day, llmWakes: 0, spendUsd: 0 };
  store.agents[agent] = current;
  return current;
}

export function monitorState(store: AgentStore, agent: AgentId): MonitorState {
  const m = store.monitors[agent] ?? { memory: {}, seen: {} };
  store.monitors[agent] = m;
  return m;
}

export function globalToday(store: AgentStore, now = new Date()): AgentStore['global']['today'] {
  const day = utcDay(now);
  if (store.global.today.day !== day) store.global.today = { day, spendUsd: 0 };
  return store.global.today;
}
