/**
 * Mode and status lines of the learned schedules, for `/agents`, the presence
 * message and the chat tool. Pure: reads the store it's given.
 */
import type { AgentStore } from '../autonomy/state';
import { localClock, localDate } from './time';
import type { LearnedMode, LearnedScheduleDef } from './types';

const MODES: LearnedMode[] = ['off', 'shadow', 'live'];

export function resolveMode(def: Pick<LearnedScheduleDef, 'modeEnv' | 'defaultMode'>, env: NodeJS.ProcessEnv = process.env): LearnedMode {
  const raw = env[def.modeEnv]?.trim().toLowerCase();
  return MODES.includes(raw as LearnedMode) ? (raw as LearnedMode) : def.defaultMode;
}

export function renderLearnedStatus(defs: LearnedScheduleDef[], store: AgentStore, now = new Date()): string[] {
  const learned = store.learned ?? {};
  return defs.map((def) => {
    const s = learned[def.id];
    const mode = resolveMode(def);
    if (mode === 'off') return `**${def.label}** ⏹ off`;
    if (s?.notConfigured) return `**${def.label}** ⚪ not set up (needs ${s.notConfigured})`;
    const today = localDate(def.timeZone, now);
    const clock = (iso: string) => localClock(def.timeZone, new Date(iso));
    const parts = [`**${def.label}** (${mode})`];
    if (s?.plan?.date === today) {
      parts.push(s.plan.windows.length ? `today: ${s.plan.windows.map((w) => `${clock(w.start)}–${clock(w.end)}`).join(', ')}` : 'today: no windows');
    } else {
      parts.push(s?.lastRunAt ? 'no plan for today' : 'first plan after the next nightly run');
    }
    if (s?.lastScore) parts.push(`${s.lastScore.date}: ${s.lastScore.hits}/${s.lastScore.draws} cold starts covered, ${s.lastScore.wastedWindows} wasted`);
    if (s?.lastOutcome?.startsWith('failed')) parts.push(`last run ${s.lastOutcome}`);
    if (s?.warning) parts.push(`⚠️ ${s.warning}`);
    return parts.join(' · ');
  });
}
