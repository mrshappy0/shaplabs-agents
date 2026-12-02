/**
 * Self-scheduling: an agent asks to look again later, code decides when.
 *
 *   - The delay is clamped to the agent's limits (src/autonomy/config.ts).
 *   - Each key (e.g. "post-update-watchdog:radarr") has at most one pending
 *     wake. Scheduling again replaces it: the old event still fires, but its
 *     wakeId no longer matches and claimWake() turns it away, so an agent
 *     can't pile up wakes.
 *   - A paused agent can't schedule anything.
 *
 * Wakes are Inngest events for the agent's workflow (`workflow.<id>`) with a
 * future `ts`, so they survive restarts and deploys, and the workflow's
 * flow control (throttle, concurrency) applies on top.
 */
import { randomUUID } from 'node:crypto';
import { inngest } from '../mastra/inngest';
import { AGENTS, type AgentId } from './config';
import { agentLog, checkLlmBudget } from './budget';
import { agentState, readStore, updateStore } from './state';

export interface WakeEvent {
  name: string;
  data: { inputData: { key: string; wakeId: string } };
  ts: number;
}

type WakeSender = (event: WakeEvent) => Promise<void>;

const sendViaInngest: WakeSender = async (event) => {
  await inngest.send(event);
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
  return sendViaInngest;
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
      name: `workflow.${limits.workflowId}`,
      data: { inputData: { key, wakeId } },
      ts: at.getTime(),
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

/** Forget a key's pending wake (its event will be ignored when it fires). */
export function cancelWake(key: string): void {
  updateStore((store) => {
    delete store.wakes[key];
  });
}
