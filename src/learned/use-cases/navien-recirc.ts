/**
 * First learned schedule: Navien NPE-240A2 recirculation preheat.
 *
 * The heater is in "External HotButton" mode, so it recirculates only when
 * button.navien_hot_button is pressed. The learner predicts when hot water
 * will be wanted (from features.draws, recirculation runs masked out); this
 * writes those windows to calendar.recirc_preheat. In live mode an HA
 * automation on that calendar presses the button; Mastra never does.
 *
 * Mode: LEARNED_RECIRC_MODE = shadow (default) | live | off.
 */
import { ownerTimeZone } from '../../mastra/agents/owner-time';
import { learnerLedger, learnerPredictor } from '../learner-backed';
import type { LearnedScheduleDef } from '../types';

const TIME_ZONE = ownerTimeZone();

const ID = 'recirc';

export const navienRecirc: LearnedScheduleDef = {
  id: ID,
  label: 'Hot water preheat (Navien recirculation)',
  timeZone: TIME_ZONE,
  calendar: 'calendar.recirc_preheat',
  eventSummary: 'Preheat hot water',
  modeEnv: 'LEARNED_RECIRC_MODE',
  defaultMode: 'shadow',
  // The learner's windows already open 5 min early and are at most 90 (+5) min
  // long; a window means "keep the pipes hot from start to end", so the live
  // automation presses at the start and again every ~15 min inside it. These
  // rules are a safety net, not a second model.
  rules: {
    minProbability: 0.35,
    leadMinutes: 0,
    minMinutes: 10,
    maxMinutes: 95,
    mergeGapMinutes: 10,
    maxPerDay: 8,
  },
  // Writes only its own calendar. No services: pressing the button is HA's job.
  haPolicy: { owner: ID, calendars: ['calendar.recirc_preheat'], services: [] },
  liveAutomation: 'automation.recirc_preheat_from_calendar',
  predictor: learnerPredictor(ID),
  ledger: learnerLedger(ID, TIME_ZONE),
  reportExtras: (scores) => {
    const sum = (k: 'recirc_minutes' | 'burner_minutes' | 'gas_ccf') =>
      scores.reduce((s, d) => s + (d[k] ?? 0), 0);
    const known = (k: 'recirc_minutes' | 'burner_minutes' | 'gas_ccf') => scores.some((d) => typeof d[k] === 'number');
    const parts: string[] = [];
    if (known('recirc_minutes')) parts.push(`recirculation ${Math.round(sum('recirc_minutes'))} min`);
    if (known('burner_minutes')) parts.push(`burner ${Math.round(sum('burner_minutes'))} min`);
    if (known('gas_ccf')) parts.push(`gas ${sum('gas_ccf').toFixed(2)} CCF`);
    const lines = parts.length ? [`🔥 ${parts.join(' · ')}`] : [];
    // Measured only: answers "would skipping windows when nobody is home help?".
    const guards = scores.map((s) => s.presence_guard).filter((g): g is NonNullable<typeof g> => Boolean(g));
    if (guards.length) {
      const g = guards.reduce((a, b) => ({
        windows_skipped: a.windows_skipped + b.windows_skipped,
        wasted_avoided: a.wasted_avoided + b.wasted_avoided,
        hits_lost: a.hits_lost + b.hits_lost,
      }));
      lines.push(
        `🏠 A "nobody home" rule (not applied) would have skipped ${g.windows_skipped} window(s): ` +
          `${g.wasted_avoided} fewer wasted, ${g.hits_lost} hit(s) lost`,
      );
    }
    return lines;
  },
};
