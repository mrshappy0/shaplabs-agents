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

const ID = 'recirc';

export const navienRecirc: LearnedScheduleDef = {
  id: ID,
  label: 'Hot water preheat (Navien recirculation)',
  timeZone: ownerTimeZone(),
  calendar: 'calendar.recirc_preheat',
  eventSummary: 'Preheat hot water',
  modeEnv: 'LEARNED_RECIRC_MODE',
  defaultMode: 'shadow',
  rules: {
    minProbability: 0.35,
    // A recirculation run takes a few minutes to bring hot water to the taps.
    leadMinutes: 5,
    minMinutes: 10,
    maxMinutes: 60,
    mergeGapMinutes: 15,
    maxPerDay: 8,
  },
  // Writes only its own calendar. No services: pressing the button is HA's job.
  haPolicy: { owner: ID, calendars: ['calendar.recirc_preheat'], services: [] },
  liveAutomation: 'automation.recirc_preheat_from_calendar',
  predictor: learnerPredictor(ID),
  ledger: learnerLedger(ID),
  reportExtras: (scores) => {
    const sum = (k: 'recirc_minutes' | 'burner_minutes' | 'gas_ccf') =>
      scores.reduce((s, d) => s + (d[k] ?? 0), 0);
    const known = (k: 'recirc_minutes' | 'burner_minutes' | 'gas_ccf') => scores.some((d) => typeof d[k] === 'number');
    const parts: string[] = [];
    if (known('recirc_minutes')) parts.push(`recirculation ${Math.round(sum('recirc_minutes'))} min`);
    if (known('burner_minutes')) parts.push(`burner ${Math.round(sum('burner_minutes'))} min`);
    if (known('gas_ccf')) parts.push(`gas ${sum('gas_ccf').toFixed(2)} CCF`);
    return parts.length ? [`🔥 ${parts.join(' · ')}`] : [];
  },
};
