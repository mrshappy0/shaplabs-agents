/**
 * Self-scheduling: an agent asks to look again later, code decides when.
 *
 *   - The delay is clamped to the agent's limits (src/autonomy/config.ts).
 *   - Each key (e.g. "post-update-watchdog:radarr") has at most one pending
 *     wake. Scheduling again replaces it: the old wake is deleted, and if it
 *     fires anyway its wakeId no longer matches and claimWake() turns it away,
 *     so an agent can't pile up wakes.
 *   - A paused agent can't schedule anything.
 *
 * Wakes are one-off Mastra schedules (`mastra.schedules.create({ runAt })`)
 * for the agent's workflow, stored in our LibSQL database, so they survive
 * restarts and deploys: a wake that came due while the container was down
 * fires on the scheduler's first tick after boot. The workflow's flow gate
 * (src/autonomy/flow-gate.ts) applies on top.
 */
import { randomUUID } from 'node:crypto';
import type { CreateWorkflowScheduleInput } from '@mastra/core/schedules';
import { AGENTS, type AgentId } from './config';
import { agentLog, checkLlmBudget } from './budget';
import { agentState, readStore, updateStore } from './state';

export interface WakeEvent {
  /** Mastra workflow that handles the wake. */
  workflowId: string;
  /** Input for that workflow run. */
  inputData: { key: string; wakeId: string };
  /** When to run, ms since the epoch. */
  runAt: number;
}

type WakeSender = (event: WakeEvent) => Promise<void>;

/** The part of `mastra.schedules` wakes need. */
export interface WakeSchedules {
  create(input: CreateWorkflowScheduleInput): Promise<{ id: string }>;
  delete(id: string): Promise<void>;
}

/**
 * Schedule id for a key's wake: one row per key. Mastra slugifies the ids it
 * is given on create() but not on delete(), so build the canonical form
 * (`schedule_` + lowercase alphanumerics and single dashes) ourselves.
 */
export function wakeScheduleId(key: string): string {
  const slug = key
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `schedule_wake-${slug}`;
}

/** Mastra rejects a `runAt` that isn't in the future. */
const MIN_LEAD_MS = 1_000;

let schedules: WakeSchedules | null = null;

/** Called once at boot (src/mastra/index.ts) with `mastra.schedules`. */
export function bindWakeSchedules(s: WakeSchedules | null): void {
  schedules = s;
}

export function createScheduleSender(s: WakeSchedules, clock: () => number = Date.now): WakeSender {
  return async (event) => {
    const id = wakeScheduleId(event.inputData.key);
    // Replace the key's previous wake (fired, pending or missing: all fine).
    await s.delete(id);
    const created = await s.create({
      id,
      workflowId: event.workflowId,
      runAt: Math.max(event.runAt, clock() + MIN_LEAD_MS),
      timezone: 'UTC',
      inputData: event.inputData,
      metadata: { kind: 'agent-wake' },
    });
    // Should never happen; if Mastra changes its id rules, the next replace would leak rows.
    if (created.id !== id) agentLog('wake.schedule-id-mismatch', { expected: id, got: created.id });
  };
}

const sendViaMastraSchedules: WakeSender = async (event) => {
  if (!schedules) throw new Error('wake scheduler not ready');
  await createScheduleSender(schedules)(event);
};

let sender: WakeSender | null = null;

/** Replace how wakes are sent (tests). Pass null to restore the default. */
export function setWakeSender(fn: WakeSender | null): void {
  sender = fn;
}

function currentSender(): WakeSender {
  if (sender) return sender;
  // AGENT_WAKES=off turns sending into a no-op (the test suite sets it).
  if (process.env.AGENT_WAKES === 'off') return async () => {};
  return sendViaMastraSchedules;
}

export interface ScheduleRequest {
  delayMinutes: number;
  reason: string;
}

export interface ScheduleResult {
  accepted: boolean;
  /** ISO time actually used (when accepted). */
  scheduledFor?: string;
  /** The requested delay, when it was outside the limits. */
  clampedFrom?: number;
  delayMinutes: number;
  /** LLM wakes left for this agent today. */
  budgetLeft: number;
  note?: string;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

async function schedule(
  agent: AgentId,
  key: string,
  req: ScheduleRequest,
  minDelayMin: number,
  now: Date,
): Promise<ScheduleResult> {
  const limits = AGENTS[agent];
  const budget = checkLlmBudget(agent, now);
  const requested = Number.isFinite(req.delayMinutes) ? req.delayMinutes : minDelayMin;
  const delayMinutes = clamp(Math.round(requested), minDelayMin, limits.maxDelayMin);
  const clampedFrom = delayMinutes !== requested ? req.delayMinutes : undefined;

  if (agentState(readStore(), agent, now).paused) {
    return { accepted: false, delayMinutes, clampedFrom, budgetLeft: budget.llmWakesLeft, note: 'agent is paused' };
  }

  const at = new Date(now.getTime() + delayMinutes * 60_000);
  const wakeId = randomUUID();
  updateStore((store) => {
    store.wakes[key] = { agent, wakeId, at: at.toISOString(), reason: req.reason.slice(0, 200) };
  });

  try {
    await currentSender()({
      workflowId: limits.workflowId,
      inputData: { key, wakeId },
      runAt: at.getTime(),
    });
  } catch (err) {
    // The pending entry stays, so the heartbeat sees it overdue and re-arms it.
    const error = err instanceof Error ? err.message : String(err);
    agentLog('wake.send-failed', { agent, key, error });
    return { accepted: false, delayMinutes, clampedFrom, budgetLeft: budget.llmWakesLeft, note: `send failed: ${error}` };
  }
  agentLog('wake.scheduled', { agent, key, due: at.toISOString(), delayMinutes, clampedFrom, reason: req.reason });

  return { accepted: true, scheduledFor: at.toISOString(), delayMinutes, clampedFrom, budgetLeft: budget.llmWakesLeft };
}

/** The model's request to look again. Clamped to [llmMinDelayMin, maxDelayMin]. */
export function scheduleNextCheck(agent: AgentId, key: string, req: ScheduleRequest, now = new Date()) {
  return schedule(agent, key, req, AGENTS[agent].llmMinDelayMin, now);
}

/** A rule-driven (sense-only) check. Clamped to [senseMinDelayMin, maxDelayMin]. */
export function scheduleSenseCheck(agent: AgentId, key: string, req: ScheduleRequest, now = new Date()) {
  return schedule(agent, key, req, AGENTS[agent].senseMinDelayMin, now);
}

/**
 * Called when a wake fires. True only for the current wake of that key; the
 * pending entry is removed so the same wake can't run twice.
 */
export function claimWake(key: string, wakeId: string): boolean {
  return updateStore((store) => {
    if (store.wakes[key]?.wakeId !== wakeId) return false;
    delete store.wakes[key];
    return true;
  });
}

/** Forget a key's pending wake (its schedule will be turned away by claimWake if it fires). */
export function cancelWake(key: string): void {
  updateStore((store) => {
    delete store.wakes[key];
  });
}
