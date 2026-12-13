/**
 * Generic runner for "monitor" agents: the same cheap-senses / expensive-brain
 * loop as the watchdog, for things that are always worth watching (Tower,
 * media, network, backups, Home Assistant).
 *
 * Each wake:
 *   1. senses ($0): the agent's own code reads its APIs and turns what it sees
 *      into findings with stable ids (plus whatever baselines it keeps in
 *      `memory`).
 *   2. filter and dedupe: a finding the owner told us to ignore (ignores.ts)
 *      is dropped. A finding already reported (or deliberately let go) in the last
 *      day isn't new. Findings that went away are forgotten, so they're new
 *      again if they come back.
 *   3. nothing new → schedule the next routine check. Most wakes end here.
 *   4. something new → if the agent has a brain and budget, the LLM decides
 *      whether it's worth telling the owner, writes the alert, and may ask to
 *      look again sooner or later (clamped). Otherwise the rules post the alert.
 *
 * Report only: monitors read; they never change anything.
 */
import { z } from 'zod';
import { AGENTS, MONITOR_IDS, type AgentId } from './config';
import { agentLog, checkLlmBudget, isPaused, postAlert, recordLlmRun } from './budget';
import { recordLlmFailure, recordLlmSuccess } from './llm-health';
import { bareModel, CHEAP_MODEL } from './models';
import { refreshPresence } from './presence';
import { activeIgnores, findIgnore, homeNoteLines } from './ignores';
import { claimWake, scheduleNextCheck, scheduleSenseCheck } from './schedule';
import { monitorState, readStore, updateStore } from './state';

export interface Finding {
  /** Stable id: the same problem gets the same id on every check. */
  id: string;
  severity: 'warn' | 'alert';
  title: string;
  detail: string;
  /** Other ids an ignore may use, e.g. with the entity's name instead of its id. */
  aliases?: string[];
  /** Report once while it stays present, instead of again every realertHours. */
  once?: boolean;
}

export interface SenseContext {
  now: Date;
  /** The agent's own baselines; changes are saved after the sense. */
  memory: Record<string, unknown>;
}

export interface SenseResult {
  findings: Finding[];
  /** Extra facts for the brain (not findings), e.g. "parity check 40% done". */
  context?: string[];
}

export interface MonitorDef {
  agent: AgentId;
  /** null when ready; otherwise what's missing (shown in /agents). */
  missingConfig(): string | null;
  sense(ctx: SenseContext): Promise<SenseResult>;
  /** Domain guidance for the brain. Leave out for a rules-only agent. */
  brainHint?: string;
  /** When a finding that is still there gets reported again. Default 24 h. */
  realertHours?: number;
}

export const monitorBrainSchema = z.object({
  alert: z.boolean().describe('true to tell the owner now; false if this is noise or expected.'),
  title: z.string().describe('Short alert title, a few words.'),
  summary: z.string().describe('Two or three plain sentences: what is going on and how serious it is.'),
  advice: z.string().describe('What the owner should do, or an empty string.'),
  nextCheckMinutes: z.number().nullable().describe('Look again sooner or later than usual; null for the usual schedule.'),
  reason: z.string().describe('Why, in a few words.'),
});

export type MonitorBrainOutput = z.infer<typeof monitorBrainSchema>;

export type MonitorThink = (prompt: string) => Promise<{
  output: MonitorBrainOutput;
  model: string;
  inputTokens: number;
  outputTokens: number;
}>;

export const monitorKey = (agent: AgentId) => `${agent}:main`;
export const MONITOR_HEARTBEAT_KEY = 'monitors:heartbeat';

export type MonitorOutcome =
  | 'stale'
  | 'unknown-agent'
  | 'paused'
  | 'not-configured'
  | 'sense-error'
  | 'quiet'
  | 'rule-alert'
  | 'brain-alert'
  | 'brain-quiet'
  | 'heartbeat';

export interface MonitorDeps {
  think: MonitorThink;
  monitors: Partial<Record<AgentId, MonitorDef>>;
  now?: () => Date;
}

const SEVERITY_ICON = { alert: '🔴', warn: '🟠' } as const;

/** Handle one wake of the monitor workflow. */
export async function runMonitorWake(input: { key: string; wakeId: string }, deps: MonitorDeps): Promise<MonitorOutcome> {
  const now = (deps.now ?? (() => new Date()))();
  if (input.key === MONITOR_HEARTBEAT_KEY) {
    await monitorHeartbeat(deps.monitors, now);
    return 'heartbeat';
  }
  const agent = input.key.split(':')[0] as AgentId;
  const def = deps.monitors[agent];
  if (!def) return 'unknown-agent';
  if (!claimWake(input.key, input.wakeId)) return 'stale';
  if (isPaused(agent)) return 'paused';
  const outcome = await runMonitor(def, deps.think, now);
  refreshPresence();
  return outcome;
}

async function scheduleRoutine(agent: AgentId, now: Date, reason = 'routine check'): Promise<void> {
  await scheduleSenseCheck(agent, monitorKey(agent), { delayMinutes: AGENTS[agent].cadenceMin ?? 60, reason }, now);
}

function setOutcome(agent: AgentId, outcome: string, now: Date, notConfigured?: string): void {
  updateStore((store) => {
    const m = monitorState(store, agent);
    m.lastRunAt = now.toISOString();
    m.lastOutcome = outcome;
    m.notConfigured = notConfigured;
  });
}

/** One check of one monitor: sense, dedupe, then brain or rules. */
export async function runMonitor(def: MonitorDef, think: MonitorThink, now: Date): Promise<MonitorOutcome> {
  const { agent } = def;
  const limits = AGENTS[agent];

  const missing = def.missingConfig();
  if (missing) {
    setOutcome(agent, 'not configured', now, missing);
    await scheduleSenseCheck(agent, monitorKey(agent), { delayMinutes: limits.maxDelayMin, reason: 'waiting for config' }, now);
    return 'not-configured';
  }

  const memory = structuredClone(monitorState(readStore(), agent).memory);
  let result: SenseResult;
  try {
    result = await def.sense({ now, memory });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    agentLog('monitor.sense-error', { agent, error });
    setOutcome(agent, `couldn't check: ${error}`.slice(0, 200), now);
    await scheduleRoutine(agent, now, 'retry after an error');
    return 'sense-error';
  }

  const realertMs = (def.realertHours ?? 24) * 3600_000;
  const fresh = updateStore((store) => {
    const m = monitorState(store, agent);
    m.memory = memory;
    // Ignored findings are dropped entirely: not alerted, not counted as open.
    const ignores = activeIgnores(store, now);
    result.findings = result.findings.filter((f) => !findIgnore(ignores, agent, [f.id, f.title, ...(f.aliases ?? [])]));
    const ids = new Set(result.findings.map((f) => f.id));
    for (const id of Object.keys(m.seen)) if (!ids.has(id)) delete m.seen[id];
    return result.findings.filter((f) => {
      const seen = m.seen[f.id];
      if (!seen) return true;
      return !f.once && now.getTime() - new Date(seen.handledAt).getTime() >= realertMs;
    });
  });

  if (fresh.length === 0) {
    setOutcome(agent, result.findings.length ? `quiet (${result.findings.length} known)` : 'all clear', now);
    await scheduleRoutine(agent, now);
    return 'quiet';
  }

  const markHandled = (note?: string) =>
    updateStore((store) => {
      const m = monitorState(store, agent);
      for (const f of fresh) {
        m.seen[f.id] = { firstAt: m.seen[f.id]?.firstAt ?? now.toISOString(), handledAt: now.toISOString(), title: f.title, aliases: f.aliases };
      }
      if (note) m.notes = [...(m.notes ?? []), `${now.toISOString().slice(0, 16)} ${note}`].slice(-5);
    });

  const findingLines = fresh.map((f) => `${SEVERITY_ICON[f.severity]} **${f.title}**: ${f.detail}`).join('\n');
  const budget = checkLlmBudget(agent, now);
  const useBrain = def.brainHint !== undefined && limits.llmWakesPerDay > 0 && budget.ok;

  if (!useBrain) {
    const why = def.brainHint === undefined || limits.llmWakesPerDay === 0 ? 'rules' : `rules only: ${budget.ok ? '' : budget.reason}`;
    await postMonitorAlert(agent, fresh.some((f) => f.severity === 'alert') ? 'needs a look' : 'heads-up', findingLines, '', why);
    markHandled(`alerted (rules): ${fresh.map((f) => f.title).join('; ')}`);
    setOutcome(agent, `alerted ${fresh.length} finding(s)`, now);
    await scheduleRoutine(agent, now);
    return 'rule-alert';
  }

  let res: Awaited<ReturnType<MonitorThink>>;
  try {
    res = await think(brainPrompt(def, result, fresh, budget.llmWakesLeft));
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    agentLog('llm.failed', { agent, error });
    await recordLlmFailure(CHEAP_MODEL, err, now);
    await postMonitorAlert(agent, 'needs a look', findingLines, '', 'rules only: LLM call failed');
    markHandled(`alerted (rules, LLM failed)`);
    setOutcome(agent, `alerted ${fresh.length} finding(s)`, now);
    await scheduleRoutine(agent, now);
    return 'rule-alert';
  }

  const { output } = res;
  await recordLlmSuccess(res.model);
  await recordLlmRun(
    { agent, model: res.model, inputTokens: res.inputTokens, outputTokens: res.outputTokens, trigger: fresh.map((f) => f.id).join(',').slice(0, 200), outcome: output.alert ? 'alert' : 'quiet' },
    now,
  );
  markHandled(`${output.alert ? 'alerted' : 'let go'}: ${output.title} (${output.reason})`.slice(0, 240));

  if (output.alert) {
    await postMonitorAlert(agent, output.title, `${output.summary}\n\n${findingLines}`, output.advice, bareModel(res.model));
  }
  setOutcome(agent, output.alert ? `alerted: ${output.title}` : `let go: ${output.reason}`.slice(0, 200), now);

  if (output.nextCheckMinutes !== null && Number.isFinite(output.nextCheckMinutes)) {
    const r = await scheduleNextCheck(agent, monitorKey(agent), { delayMinutes: output.nextCheckMinutes, reason: output.reason || 'follow-up' }, now);
    if (!r.accepted) await scheduleRoutine(agent, now);
  } else {
    await scheduleRoutine(agent, now);
  }
  return output.alert ? 'brain-alert' : 'brain-quiet';
}

function brainPrompt(def: MonitorDef, result: SenseResult, fresh: Finding[], wakesLeft: number): string {
  const limits = AGENTS[def.agent];
  const store = readStore();
  const notes = monitorState(store, def.agent).notes ?? [];
  const known = result.findings.filter((f) => !fresh.includes(f));
  return [
    `You are the ${limits.label}. ${def.brainHint}`,
    '',
    'New findings:',
    ...fresh.map((f) => `- [${f.severity}] ${f.title}: ${f.detail}`),
    known.length ? `\nStill present, already reported:\n${known.map((f) => `- ${f.title}`).join('\n')}` : '',
    result.context?.length ? `\nContext (background only, not problems to report):\n${result.context.map((c) => `- ${c}`).join('\n')}` : '',
    notes.length ? `\nYour recent decisions:\n${notes.map((n) => `- ${n}`).join('\n')}` : '',
    ...homeNoteLines(store),
    '',
    `Routine checks run every ${limits.cadenceMin} min. nextCheckMinutes may be ${limits.llmMinDelayMin}–${limits.maxDelayMin}, or null.`,
    `LLM calls left today for you: ${wakesLeft - 1}.`,
  ]
    .filter((l) => l !== '')
    .join('\n');
}

async function postMonitorAlert(agent: AgentId, title: string, description: string, advice: string, footerNote: string) {
  const label = AGENTS[agent].label;
  await postAlert('', {
    embeds: [
      {
        title: `${label}: ${title}`.slice(0, 250),
        description: description.slice(0, 3900),
        color: 0xe67e22,
        fields: advice.trim() ? [{ name: 'Suggestion', value: advice.slice(0, 1000) }] : [],
        footer: { text: `${label} · ${footerNote} · report only` },
        timestamp: new Date().toISOString(),
      },
    ],
  });
}

/** Overdue by more than this → the wake was lost; re-arm it. */
const LOST_WAKE_MS = 15 * 60_000;

/**
 * Every 30 min from cron: make sure every monitor has a pending wake, and wake
 * one that was waiting for config as soon as its config shows up (otherwise it
 * would sleep until its long "waiting for config" wake). No LLM.
 */
export async function monitorHeartbeat(monitors: Partial<Record<AgentId, MonitorDef>>, now = new Date()): Promise<void> {
  const store = readStore();
  for (const agent of MONITOR_IDS) {
    const def = monitors[agent];
    if (!def || isPaused(agent)) continue;
    const pending = store.wakes[monitorKey(agent)];
    const nowConfigured = !!store.monitors[agent]?.notConfigured && def.missingConfig() === null;
    if (!pending || nowConfigured || now.getTime() - new Date(pending.at).getTime() > LOST_WAKE_MS) {
      const reason = nowConfigured ? 'config added' : pending ? 'lost wake' : 'no wake';
      agentLog('monitor.armed', { agent, reason });
      await scheduleSenseCheck(agent, monitorKey(agent), { delayMinutes: 0, reason: nowConfigured ? 'config added' : 'first look' }, now);
    }
  }
  refreshPresence();
}

/** After `/agents resume`: look soon. */
export async function resumeMonitor(agent: AgentId, now = new Date()): Promise<void> {
  await scheduleSenseCheck(agent, monitorKey(agent), { delayMinutes: 0, reason: 'resumed' }, now);
}
