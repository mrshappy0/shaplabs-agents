/**
 * Post-update watchdog: the first "cheap senses, expensive brain" agent.
 *
 * After the apply workflow updates a container, the watchdog keeps an eye on
 * it for a while:
 *
 *   senses ($0)   Read the container from the Unraid API at +5, +15, +30 and
 *                 +60 minutes. Rules decide: fine, still starting, or a problem
 *                 (missing, stopped, restarting, unhealthy, restarted since the
 *                 update).
 *   brain ($)     Only on a problem, and only within budget: the LLM reads
 *                 what was observed and says recovered / keep watching (and
 *                 when to look again) / regression.
 *
 * All clear after the last check → the watch closes quietly. A regression, or
 * a problem the brain can't look at (budget, per-watch cap), → one Discord
 * alert and the watch closes. Watches never live longer than 24 h.
 *
 * Updates made outside the bot (Appdata Backup after its backup, Unraid's
 * Docker tab, a manual pull) are noticed by the heartbeat and watched the same
 * way, with who did it in the message (see outside-updates.ts).
 *
 * The heartbeat also reminds the owner daily of containers that are off (see
 * stopped-containers.ts).
 *
 * Not watched: a container that was stopped before its update (Unraid
 * recreates it stopped, which is expected), and one the owner told the agents
 * to ignore (`container:<name>`, see ignores.ts).
 *
 * Report only: the watchdog never changes a container.
 */
import { noopObserve } from '@mastra/core/tools';
import { z } from 'zod';
import { listDockerContainers, type ListDockerContainersOutput } from '../mastra/tools/docker-tools';
import { type AgentId } from './config';
import { agentLog, checkLlmBudget, isPaused, postAlert, recordLlmRun } from './budget';
import { homeNoteLines, isIgnored } from './ignores';
import { recordLlmFailure, recordLlmSuccess } from './llm-health';
import { CHEAP_MODEL } from './models';
import { refreshPresence } from './presence';
import { detectOutsideUpdates, updateSource } from './outside-updates';
import { remindStopped } from './stopped-containers';
import { cancelWake, claimWake, scheduleNextCheck, scheduleSenseCheck } from './schedule';
import { readStore, updateStore, type Watch, type WatchObservation } from './state';

export const WATCHDOG: AgentId = 'post-update-watchdog';

export const WATCHDOG_RULES = {
  /** Delay before each sense check: checks land at +5, +15, +30, +60 min. */
  senseDelaysMin: [5, 10, 15, 30],
  /** LLM calls one watch may use. */
  llmWakesPerWatch: 3,
  /** A watch closes after this long, whatever happened. */
  maxWatchMs: 24 * 60 * 60_000,
  /** Observations kept per watch (and shown to the brain). */
  keepObservations: 12,
  /** Slack when comparing uptime with time since the update. */
  restartSlackSec: 120,
};

/** Heartbeat input: re-arms lost wakes and closes expired watches. */
export const HEARTBEAT_KEY = 'heartbeat';

const toolCtx = { observe: noopObserve };

export const watchKey = (container: string) => `${WATCHDOG}:${container}`;

// ── Senses ────────────────────────────────────────────────────────────────────

/**
 * Upper bound of a Docker "Up …" duration in seconds, or null when the status
 * isn't "Up". Docker rounds: "N minutes" under an hour, "N hours" under two days.
 */
export function uptimeUpperBoundSec(status: string): number | null {
  const m = /^Up\s+(.+?)(?:\s+\(.*\))?$/i.exec(status.trim());
  if (!m) return null;
  const text = m[1].toLowerCase();
  if (text.startsWith('less than a second')) return 1;
  if (text.startsWith('about a minute')) return 120;
  if (text.startsWith('about an hour')) return 2 * 3600;
  const n = /^(\d+)\s+(second|minute|hour|day|week|month|year)s?/.exec(text);
  if (!n) return null;
  const unit = { second: 1, minute: 60, hour: 3600, day: 86400, week: 604800, month: 2_678_400, year: 31_622_400 }[
    n[2] as 'second'
  ];
  return (Number(n[1]) + 1) * unit;
}

export type Assessment =
  | { kind: 'ok' }
  | { kind: 'starting' }
  | { kind: 'replaced' }
  | { kind: 'problem'; problems: string[] };

/**
 * Rules over one observation. `sinceAt` is when the container should have
 * started (the update, or the last time the brain looked at a restart).
 */
export function assess(obs: WatchObservation, watch: Pick<Watch, 'newImageId'>, sinceAt: string): Assessment {
  if (!obs.found) return { kind: 'problem', problems: ['The container is gone from Unraid.'] };
  if (watch.newImageId && obs.imageId && obs.imageId !== watch.newImageId) return { kind: 'replaced' };

  const status = obs.status ?? '';
  const state = (obs.state ?? '').toLowerCase();
  const problems: string[] = [];
  if (/restarting/i.test(status)) problems.push(`It is restart-looping (${status}).`);
  else if (state !== 'running') problems.push(`It is not running: state ${obs.state}, status "${status}".`);
  if (/\(unhealthy\)/i.test(status)) problems.push(`Its healthcheck fails (${status}).`);

  const upper = uptimeUpperBoundSec(status);
  const sinceSec = (new Date(obs.at).getTime() - new Date(sinceAt).getTime()) / 1000;
  if (state === 'running' && upper !== null && upper + WATCHDOG_RULES.restartSlackSec < sinceSec) {
    problems.push(`It restarted on its own: "${status}", but it was started ${Math.round(sinceSec / 60)} min ago.`);
  }

  if (problems.length > 0) return { kind: 'problem', problems };
  if (/health:\s*starting/i.test(status)) return { kind: 'starting' };
  return { kind: 'ok' };
}

async function observe(container: string, now: Date): Promise<WatchObservation | { error: string }> {
  const list = (await listDockerContainers.execute!({ stateFilter: null }, toolCtx)) as ListDockerContainersOutput;
  if (list.error) return { error: list.error };
  const c = list.containers.find((x) => x.name === container);
  const at = now.toISOString();
  return c ? { at, found: true, state: c.state, status: c.status, imageId: c.imageId } : { at, found: false };
}

// ── Brain ─────────────────────────────────────────────────────────────────────

export const brainOutputSchema = z.object({
  verdict: z.enum(['recovered', 'keep-watching', 'regression']),
  summary: z.string().describe('One or two plain sentences for the owner, about this container.'),
  advice: z.string().describe('What the owner should do, or an empty string.'),
  nextCheckMinutes: z.number().nullable().describe('Only for keep-watching: when to look again.'),
  reason: z.string().describe('Why that verdict and timing, in a few words.'),
});

export type BrainOutput = z.infer<typeof brainOutputSchema>;

export interface ThinkResult {
  output: BrainOutput;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export type Think = (prompt: string) => Promise<ThinkResult>;

function brainPrompt(watch: Watch, problems: string[], budgetLeft: number): string {
  const started = new Date(watch.startedAt);
  const rel = (iso: string) => `+${Math.round((new Date(iso).getTime() - started.getTime()) / 60_000)} min`;
  return [
    `Container: ${watch.container}`,
    `Updated at: ${watch.startedAt} (image ${short(watch.previousImageId)} → ${short(watch.newImageId)})` +
      (watch.source ? `, by ${watch.source}, not by the update bot` : ''),
    '',
    'Observations since the update:',
    ...watch.observations.map((o) =>
      o.found ? `- ${rel(o.at)}: state ${o.state}, status "${o.status}"` : `- ${rel(o.at)}: container not found`,
    ),
    '',
    'Problems the rules found just now:',
    ...problems.map((p) => `- ${p}`),
    watch.lastBrainNote ? `\nWhat you said last time: ${watch.lastBrainNote}` : '',
    '',
    `Budget: you may be called ${Math.min(budgetLeft, WATCHDOG_RULES.llmWakesPerWatch - watch.llmWakes) - 1} more time(s) for this watch.`,
    'If you choose keep-watching, nextCheckMinutes must be between 15 and 360.',
    ...homeNoteLines(),
  ].join('\n');
}

const short = (id?: string) => (id ? id.replace(/^sha256:/, '').slice(0, 12) : 'unknown');

// ── Watches ───────────────────────────────────────────────────────────────────

export interface WatchRequest {
  container: string;
  previousImageId?: string;
  newImageId?: string;
  /** false: it was stopped before the update, so staying stopped is expected. */
  wasRunning?: boolean;
  /** Who updated it, when not the bot. */
  source?: string;
}

/** Why a container that was just updated isn't watched, or null to watch it. */
export function skipWatchReason(item: WatchRequest, now = new Date()): string | null {
  if (item.wasRunning === false) return 'it was stopped before the update';
  const ignore = isIgnored(WATCHDOG, [`container:${item.container}`, item.container], now);
  return ignore ? `ignored (${ignore.id})` : null;
}

/** Start (or restart) watching containers that were just updated. Never throws. */
export async function startWatches(items: WatchRequest[], now = new Date()): Promise<void> {
  let started = 0;
  for (const item of items) {
    try {
      const skip = skipWatchReason(item, now);
      if (skip) {
        agentLog('watch.skipped', { agent: WATCHDOG, container: item.container, reason: skip });
        continue;
      }
      started++;
      updateStore((store) => {
        store.watches[item.container] = {
          container: item.container,
          startedAt: now.toISOString(),
          previousImageId: item.previousImageId,
          newImageId: item.newImageId,
          ...(item.source ? { source: item.source } : {}),
          checks: 0,
          llmWakes: 0,
          observations: [],
        };
      });
      agentLog('watch.start', { agent: WATCHDOG, container: item.container });
      await scheduleSenseCheck(
        WATCHDOG,
        watchKey(item.container),
        { delayMinutes: WATCHDOG_RULES.senseDelaysMin[0], reason: `first look at ${item.container} after its update` },
        now,
      );
    } catch (err) {
      agentLog('watch.start-failed', { container: item.container, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (started > 0) refreshPresence();
}

function closeWatch(container: string, outcome: string, fields: Record<string, string | number> = {}): void {
  updateStore((store) => {
    delete store.watches[container];
  });
  cancelWake(watchKey(container));
  agentLog('watch.closed', { agent: WATCHDOG, container, outcome, ...fields });
  refreshPresence();
}

async function postWatchAlert(
  title: string,
  description: string,
  fields: { name: string; value: string }[],
  footer: string,
  source?: string,
) {
  if (source) fields = [{ name: 'Updated by', value: source }, ...fields];
  await postAlert('', {
    embeds: [
      {
        title,
        description: description.slice(0, 2000),
        color: 0xe67e22,
        fields: fields.filter((f) => f.value.trim()).map((f) => ({ name: f.name, value: f.value.slice(0, 1000) })),
        footer: { text: footer },
        timestamp: new Date().toISOString(),
      },
    ],
  });
}

export type WakeOutcome =
  | 'stale'
  | 'no-watch'
  | 'paused'
  | 'expired'
  | 'sense-error'
  | 'replaced'
  | 'healthy'
  | 'checking'
  | 'rule-alert'
  | 'brain-recovered'
  | 'brain-watching'
  | 'brain-regression'
  | 'heartbeat';

export interface WakeDeps {
  think: Think;
  now?: () => Date;
}

/** Handle one wake of the watchdog. Called by post-update-watchdog-workflow. */
export async function runWatchdogWake(input: { key: string; wakeId: string }, deps: WakeDeps): Promise<WakeOutcome> {
  const now = deps.now ?? (() => new Date());
  if (input.key === HEARTBEAT_KEY) {
    await heartbeat(now());
    return 'heartbeat';
  }
  if (!claimWake(input.key, input.wakeId)) return 'stale';

  const container = input.key.slice(`${WATCHDOG}:`.length);
  const watch = readStore().watches[container];
  if (!watch) return 'no-watch';
  if (isPaused(WATCHDOG)) return 'paused';
  if (now().getTime() - new Date(watch.startedAt).getTime() > WATCHDOG_RULES.maxWatchMs) {
    closeWatch(container, 'expired');
    return 'expired';
  }

  const seen = await observe(container, now());
  if ('error' in seen) {
    agentLog('watch.sense-error', { container, error: seen.error });
    await scheduleSenseCheck(WATCHDOG, input.key, { delayMinutes: 10, reason: `Unraid didn't answer; retry ${container}` }, now());
    return 'sense-error';
  }

  const updated = updateStore((store) => {
    const w = store.watches[container];
    if (!w) return null;
    w.checks += 1;
    w.observations = [...w.observations, seen].slice(-WATCHDOG_RULES.keepObservations);
    return { ...w };
  });
  if (!updated) return 'no-watch';

  const sinceAt = updated.sinceAt ?? updated.startedAt;
  let verdict = assess(seen, updated, sinceAt);
  const lastCheck = updated.checks >= WATCHDOG_RULES.senseDelaysMin.length;
  if (verdict.kind === 'starting' && lastCheck) {
    verdict = { kind: 'problem', problems: [`It still isn't healthy an hour after the update (${seen.status}).`] };
  }

  if (verdict.kind === 'replaced') {
    closeWatch(container, 'replaced', { note: 'the container runs a different image now (updated again or rolled back)' });
    return 'replaced';
  }
  if (verdict.kind === 'ok' && lastCheck) {
    closeWatch(container, 'healthy', { checks: updated.checks });
    return 'healthy';
  }
  if (verdict.kind !== 'problem') {
    await scheduleNextSense(container, updated.checks, now());
    return 'checking';
  }

  return brainOrAlert(updated, verdict.problems, deps.think, now());
}

async function scheduleNextSense(container: string, checksDone: number, now: Date): Promise<void> {
  const delays = WATCHDOG_RULES.senseDelaysMin;
  const delay = delays[Math.min(checksDone, delays.length - 1)];
  await scheduleSenseCheck(WATCHDOG, watchKey(container), { delayMinutes: delay, reason: `routine check of ${container}` }, now);
  refreshPresence();
}

async function brainOrAlert(watch: Watch, problems: string[], think: Think, now: Date): Promise<WakeOutcome> {
  const { container } = watch;
  const budget = checkLlmBudget(WATCHDOG, now);
  const capReached = watch.llmWakes >= WATCHDOG_RULES.llmWakesPerWatch;

  if (!budget.ok || capReached) {
    const why = capReached ? `already looked ${watch.llmWakes} times` : budget.ok ? '' : budget.reason;
    await postWatchAlert(`⚠️ ${container} looks unhealthy after its update`,
      problems.join('\n'),
      [],
      `Post-update watchdog · rules only (${why}) · report only`,
      watch.source,
    );
    closeWatch(container, 'rule-alert', { why });
    return 'rule-alert';
  }

  let result: ThinkResult;
  try {
    result = await think(brainPrompt(watch, problems, budget.llmWakesLeft));
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    agentLog('llm.failed', { agent: WATCHDOG, container, error });
    await recordLlmFailure(CHEAP_MODEL, err, now);
    await postWatchAlert(`⚠️ ${container} looks unhealthy after its update`, problems.join('\n'), [], `Post-update watchdog · rules only (LLM call failed) · report only`, watch.source);
    closeWatch(container, 'rule-alert', { why: 'llm failed' });
    return 'rule-alert';
  }

  const { output } = result;
  await recordLlmSuccess(result.model);
  await recordLlmRun({
    agent: WATCHDOG,
    model: result.model,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    trigger: `watch:${container}`,
    outcome: output.verdict,
  }, now);
  updateStore((store) => {
    const w = store.watches[container];
    if (!w) return;
    w.llmWakes += 1;
    w.lastBrainNote = `${output.verdict}: ${output.reason}`.slice(0, 300);
    // Count restarts from here on, so one the brain has seen isn't flagged again.
    w.sinceAt = now.toISOString();
  });

  if (output.verdict === 'regression') {
    await postWatchAlert(`⚠️ ${container}: likely regression after its update`,
      output.summary,
      [
        { name: 'What I saw', value: problems.join('\n') },
        { name: 'Suggestion', value: output.advice },
      ],
      'Post-update watchdog · report only, nothing was changed',
      watch.source,
    );
    closeWatch(container, 'regression');
    return 'brain-regression';
  }

  if (output.verdict === 'keep-watching') {
    const res = await scheduleNextCheck(
      WATCHDOG,
      watchKey(container),
      { delayMinutes: output.nextCheckMinutes ?? 30, reason: output.reason || `recheck ${container}` },
      now,
    );
    if (!res.accepted) {
      await postWatchAlert(`⚠️ ${container} looks unhealthy after its update`, output.summary, [
        { name: 'What I saw', value: problems.join('\n') },
      ], `Post-update watchdog · couldn't schedule another look (${res.note}) · report only`, watch.source);
      closeWatch(container, 'rule-alert', { why: res.note ?? 'not scheduled' });
      return 'rule-alert';
    }
    refreshPresence();
    return 'brain-watching';
  }

  // recovered: back to the routine checks.
  await scheduleNextSense(container, watch.checks, now);
  return 'brain-recovered';
}

// ── Heartbeat and resume ──────────────────────────────────────────────────────

/** Overdue by more than this → the wake was lost (schedule failed, or a run dropped by a restart); re-arm it. */
const LOST_WAKE_MS = 15 * 60_000;

/** Runs every 30 min from cron: close expired watches, re-arm lost wakes, look over all containers. No LLM. */
export async function heartbeat(now = new Date()): Promise<void> {
  if (isPaused(WATCHDOG)) return;
  const store = readStore();
  for (const watch of Object.values(store.watches)) {
    if (now.getTime() - new Date(watch.startedAt).getTime() > WATCHDOG_RULES.maxWatchMs) {
      closeWatch(watch.container, 'expired');
      continue;
    }
    const pending = store.wakes[watchKey(watch.container)];
    if (!pending || now.getTime() - new Date(pending.at).getTime() > LOST_WAKE_MS) {
      agentLog('watch.rearmed', { container: watch.container });
      await scheduleSenseCheck(WATCHDOG, watchKey(watch.container), { delayMinutes: 0, reason: `re-arm ${watch.container}` }, now);
    }
  }
  await checkContainers(now);
  refreshPresence();
}

type Containers = ListDockerContainersOutput['containers'];

/**
 * List the containers once (one Unraid call, no LLM) for the two checks that
 * look at all of them: updates made outside the bot, and containers left off.
 * Never throws; one check failing doesn't stop the other.
 */
async function checkContainers(now: Date): Promise<void> {
  let others: Containers;
  try {
    const list = (await listDockerContainers.execute!({ stateFilter: null }, toolCtx)) as ListDockerContainersOutput;
    if (list.error) {
      agentLog('containers.sense-error', { error: list.error });
      return;
    }
    // Not the bot's own container: a deploy recreates it, and it can't watch itself.
    // Docker sets HOSTNAME to the container id's first 12 characters; Unraid's id may carry a "<server>:" prefix.
    const self = process.env.HOSTNAME;
    const isSelf = (dockerId: string) => !!self && /^[0-9a-f]{12}$/.test(self) && (dockerId.split(':').pop() ?? '').startsWith(self);
    others = list.containers.filter((c) => !isSelf(c.dockerId));
  } catch (err) {
    agentLog('containers.sense-error', { error: err instanceof Error ? err.message : String(err) });
    return;
  }
  await checkOutsideUpdates(others, now);
  try {
    await remindStopped(others, now);
  } catch (err) {
    agentLog('stopped-containers.failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Notice containers updated outside the bot since the last heartbeat, say so
 * once (with who did it, when known) and watch them like the bot's own
 * updates. Never throws.
 */
async function checkOutsideUpdates(others: Containers, now: Date): Promise<void> {
  try {
    const changes = detectOutsideUpdates(others, now);
    if (changes.length === 0) return;

    const items = changes.map((c) => ({ ...c, source: updateSource(c.container, now) }));
    const lines: string[] = [];
    for (const item of items) {
      const skip = skipWatchReason(item, now);
      agentLog('outside-update', { container: item.container, source: item.source, watched: skip ? `no: ${skip}` : 'yes' });
      lines.push(`• **${item.container}**: by ${item.source}${skip ? `; not watched (${skip})` : ''}`);
    }
    await postAlert('', {
      embeds: [
        {
          title: `🔄 Updated outside the bot (${items.length})`,
          description: lines.join('\n').slice(0, 2000),
          color: 0x3498db,
          footer: { text: 'Post-update watchdog · watching them for an hour, like the bot’s own updates · report only' },
          timestamp: now.toISOString(),
        },
      ],
    });
    await startWatches(items, now);
  } catch (err) {
    agentLog('outside-updates.failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

/** After `/agents resume`: give every open watch a fresh look soon. */
export async function resumeWatches(now = new Date()): Promise<number> {
  const watches = Object.values(readStore().watches);
  for (const w of watches) {
    await scheduleSenseCheck(WATCHDOG, watchKey(w.container), { delayMinutes: 0, reason: `resumed: look at ${w.container}` }, now);
  }
  refreshPresence();
  return watches.length;
}
