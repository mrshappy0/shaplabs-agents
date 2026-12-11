/**
 * The nightly and weekly jobs for every learned schedule. Plain code, no LLM.
 *
 * Nightly, per use case (each one on its own: one failing doesn't stop the rest):
 *   1. score yesterday's plan against what happened (the ledger);
 *   2. get today's windows from the predictor and apply the window rules;
 *   3. replace today's events on the use case's HA calendar;
 *   4. save the plan to the ledger, so tomorrow night can score it;
 *   5. check HA's live automation agrees with the mode.
 * It posts to Discord only when something needs a person: a failure, or a
 * mode/automation mismatch. The weekly job posts the scorecard.
 */
import { HaClient } from '../integrations/home-assistant/client';
import { learnerConfigured, type DayScore } from '../integrations/homedata/learner';
import { postMessage } from '../utils/discord-bot';
import { agentLog } from '../autonomy/budget';
import { readStore, updateStore, type LearnedRunState } from '../autonomy/state';
import { refreshPresence } from '../autonomy/presence';
import { replaceDayOnCalendar } from './calendar';
import { resolveMode } from './status';
import { addDays, localDate, localDayBounds } from './time';
import type { LearnedMode, LearnedScheduleDef } from './types';
import { applyWindowRules, windowMinutes } from './windows';

export interface LearnedDeps {
  now?: Date;
  /** HA client for a use case; null when not configured. */
  ha?: (def: LearnedScheduleDef) => HaClient | null;
  /** Post a message to the channel. */
  post?: (content: string) => Promise<void>;
  /** Whether the ledger/predictor backend is configured (default: LEARNER_URL is set). */
  backendConfigured?: () => boolean;
}

async function defaultPost(content: string): Promise<void> {
  const channelId = process.env.DISCORD_CHANNEL_ID;
  if (!channelId) return;
  await postMessage(channelId, { content, allowed_mentions: { parse: [] } });
}

function setState(id: string, fn: (s: LearnedRunState) => void): void {
  updateStore((store) => {
    store.learned ??= {};
    const s = store.learned[id] ?? { mode: 'shadow' };
    fn(s);
    store.learned[id] = s;
  });
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface NightlyResult {
  id: string;
  outcome: string;
  problem?: string;
}

/** One use case's nightly run. Never throws: problems are returned (and posted by runNightly). */
export async function runNightlyFor(def: LearnedScheduleDef, deps: LearnedDeps = {}): Promise<NightlyResult> {
  const now = deps.now ?? new Date();
  const mode = resolveMode(def);
  const today = localDate(def.timeZone, now);
  const yesterday = addDays(today, -1);

  if (mode === 'off') {
    setState(def.id, (s) => {
      s.mode = mode;
      s.lastRunAt = now.toISOString();
      s.lastOutcome = 'off';
      delete s.notConfigured;
    });
    return { id: def.id, outcome: 'off' };
  }

  const ha = (deps.ha ?? ((d) => HaClient.fromEnv(d.haPolicy)))(def);
  const backendOk = (deps.backendConfigured ?? learnerConfigured)();
  const missing = [!ha && 'HA_AUTOMATION_TOKEN', !backendOk && 'LEARNER_URL'].filter(Boolean).join(', ');
  if (missing) {
    setState(def.id, (s) => {
      s.mode = mode;
      s.lastRunAt = now.toISOString();
      s.notConfigured = missing;
      s.lastOutcome = 'not set up';
    });
    return { id: def.id, outcome: `not set up (needs ${missing})` };
  }
  const client = ha!;
  const notes: string[] = [];
  const problems: string[] = [];

  // 1. Score yesterday.
  let score: DayScore | null = null;
  try {
    score = await def.ledger.score(yesterday);
    notes.push(score ? `scored ${yesterday}: ${score.hits}/${score.draws} cold-start draws covered, ${score.wasted_windows} wasted` : `nothing to score for ${yesterday}`);
  } catch (err) {
    problems.push(`scoring ${yesterday} failed: ${errText(err)}`);
  }

  // 2–4. Predict today, write the calendar, save the plan.
  let planState: LearnedRunState['plan'];
  try {
    const prediction = await def.predictor.predict(today);
    if (!prediction) {
      notes.push('model not ready, no windows today');
    } else {
      const { start, end } = localDayBounds(def.timeZone, today);
      const windows = applyWindowRules(prediction.windows, def.rules, start, end);
      const modelName = `${prediction.model.id}${prediction.model.version ? `@${prediction.model.version}` : ''}`;
      const written = await replaceDayOnCalendar(client, def, today, windows, { mode, model: modelName });
      await def.ledger.savePlan(today, { mode, model: prediction.model, windows });
      planState = {
        date: today,
        model: modelName,
        windows: windows.map((w) => ({ start: w.start.toISOString(), end: w.end.toISOString(), probability: w.probability })),
      };
      notes.push(`${written.added} window(s), ${windowMinutes(windows)} min (replaced ${written.removed})`);
    }
  } catch (err) {
    problems.push(`planning ${today} failed: ${errText(err)}`);
  }

  // 5. Does HA agree with the mode?
  let warning: string | undefined;
  if (def.liveAutomation) {
    try {
      const auto = await client.getState(def.liveAutomation);
      if (mode === 'shadow' && auto?.state === 'on') {
        warning = `${def.liveAutomation} is ON but the mode is shadow: HA is acting on the calendar. Turn it off, or set ${def.modeEnv}=live.`;
      } else if (mode === 'live' && auto?.state !== 'on') {
        warning = `mode is live but ${def.liveAutomation} is ${auto ? auto.state : 'missing'}: nothing acts on the calendar.`;
      }
    } catch (err) {
      notes.push(`couldn't read ${def.liveAutomation}: ${errText(err)}`);
    }
  }

  const outcome = problems.length ? `failed: ${problems.join('; ')}` : notes.join('; ');
  setState(def.id, (s) => {
    s.mode = mode;
    s.lastRunAt = now.toISOString();
    s.lastOutcome = outcome;
    delete s.notConfigured;
    if (planState) s.plan = planState;
    if (score) {
      s.lastScore = {
        date: score.date,
        hits: score.hits,
        misses: score.misses,
        wastedWindows: score.wasted_windows,
        draws: score.draws,
        hitRate: score.hit_rate ?? null,
      };
    }
    // A new warning is posted once; the state keeps it for /agents until it clears.
    s.warning = warning;
  });

  const problem = [...problems, ...(warning ? [warning] : [])].join('\n');
  return { id: def.id, outcome, ...(problem ? { problem } : {}) };
}

export async function runNightly(defs: LearnedScheduleDef[], deps: LearnedDeps = {}): Promise<NightlyResult[]> {
  const post = deps.post ?? defaultPost;
  const before = readStore().learned ?? {};
  const results: NightlyResult[] = [];
  for (const def of defs) {
    const r = await runNightlyFor(def, deps).catch((err): NightlyResult => ({ id: def.id, outcome: 'failed', problem: errText(err) }));
    results.push(r);
    agentLog('learned.nightly', { id: r.id, outcome: r.outcome });
    if (r.problem) {
      // A warning that was already there last night isn't news; failures always are.
      const repeatWarning = !r.outcome.startsWith('failed') && before[def.id]?.warning && r.problem === before[def.id]?.warning;
      if (!repeatWarning) {
        await post(`⚠️ **${def.label}** (nightly plan): ${r.problem}`).catch((err) =>
          agentLog('learned.post_failed', { id: def.id, error: errText(err) }),
        );
      }
    }
  }
  refreshPresence();
  return results;
}

// ── Weekly scorecard ─────────────────────────────────────────────────────────

export interface WeekTotals {
  days: number;
  windows: number;
  draws: number;
  hits: number;
  misses: number;
  wasted: number;
  /** Covered draws / all draws, or null with no draws. */
  hitRate: number | null;
}

export function weekTotals(scores: DayScore[]): WeekTotals {
  const t = scores.reduce(
    (acc, s) => ({
      days: acc.days + 1,
      windows: acc.windows + s.windows,
      draws: acc.draws + s.draws,
      hits: acc.hits + s.hits,
      misses: acc.misses + s.misses,
      wasted: acc.wasted + s.wasted_windows,
    }),
    { days: 0, windows: 0, draws: 0, hits: 0, misses: 0, wasted: 0 },
  );
  return { ...t, hitRate: t.draws > 0 ? t.hits / t.draws : null };
}

const pct = (x: number | null) => (x === null ? 'n/a' : `${Math.round(x * 100)}%`);

export function renderWeeklyReport(def: LearnedScheduleDef, mode: LearnedMode, from: string, to: string, week: DayScore[], prior: DayScore[]): string {
  const t = weekTotals(week);
  const p = weekTotals(prior);
  const lines = [`📊 **${def.label}**, week ${from} → ${to} (${mode})`];
  if (t.days === 0) {
    lines.push('No scored days this week (the model may not be ready yet).');
    return lines.join('\n');
  }
  const trend = t.hitRate !== null && p.hitRate !== null ? ` (last week ${pct(p.hitRate)})` : '';
  lines.push(
    `🎯 Hit rate ${pct(t.hitRate)}${trend}: ${t.hits} of ${t.draws} cold-start draws were covered by a window`,
    `❌ Misses ${t.misses} · 💤 wasted windows ${t.wasted} of ${t.windows} · ${t.days} day(s) scored`,
    ...(def.reportExtras?.(week) ?? []),
  );
  if (mode === 'shadow') lines.push('_Shadow mode: windows are only on the calendar; nothing was pressed._');
  return lines.join('\n');
}

export async function runWeekly(defs: LearnedScheduleDef[], deps: LearnedDeps = {}): Promise<string[]> {
  const now = deps.now ?? new Date();
  const post = deps.post ?? defaultPost;
  const backendOk = (deps.backendConfigured ?? learnerConfigured)();
  const posted: string[] = [];
  for (const def of defs) {
    const mode = resolveMode(def);
    if (mode === 'off' || !backendOk) continue;
    const to = addDays(localDate(def.timeZone, now), -1);
    const from = addDays(to, -6);
    try {
      const [week, prior] = await Promise.all([def.ledger.scores(from, to), def.ledger.scores(addDays(from, -7), addDays(from, -1))]);
      const text = renderWeeklyReport(def, mode, from, to, week, prior);
      await post(text);
      posted.push(text);
    } catch (err) {
      agentLog('learned.weekly_failed', { id: def.id, error: errText(err) });
      await post(`⚠️ **${def.label}**: weekly report failed: ${errText(err)}`).catch(() => undefined);
    }
  }
  return posted;
}
