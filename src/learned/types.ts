/**
 * Learned schedules: Home Assistant automations driven by patterns learned
 * from the HomeData archive. See docs/architecture.md → "Learned schedules".
 *
 *   predictor (pluggable) → window rules → HA calendar (one per use case)
 *   → the plan is saved → next night it is scored against what happened
 *
 * Mastra never presses anything itself. In `live` mode an automation in HA,
 * triggered by the use case's calendar, does the acting; in `shadow` mode that
 * automation is off and the calendar is only a record to score. Triggers come
 * only from learned usage; presence is at most a model input, never a trigger.
 */
import type { HaPolicy } from '../integrations/home-assistant/client';
import type { DayScore, ModelInfo } from '../integrations/homedata/learner';

export type LearnedMode = 'off' | 'shadow' | 'live';

export interface TimeWindow {
  start: Date;
  end: Date;
  /** Model's confidence the window is needed, 0–1, when it gives one. */
  probability?: number;
}

export interface Prediction {
  model: ModelInfo;
  windows: TimeWindow[];
}

/** Where windows come from. The learner by default; anything else can plug in. */
export interface Predictor {
  /** Windows for a local date, or null when the model isn't ready to say. */
  predict(date: string): Promise<Prediction | null>;
}

/** Keeps the plans and scores them (the learner, by default). */
export interface Ledger {
  savePlan(date: string, plan: { mode: 'shadow' | 'live'; model: ModelInfo; windows: TimeWindow[] }): Promise<void>;
  /** Score a finished day; null when there's nothing to score (no plan that day). */
  score(date: string): Promise<DayScore | null>;
  scores(from: string, to: string): Promise<DayScore[]>;
}

/** Shapes the predictor's windows into something sane to act on. All minutes. */
export interface WindowRules {
  /** Drop windows below this probability. */
  minProbability: number;
  /** Start this much earlier than predicted (time to get hot water to the taps). */
  leadMinutes: number;
  /** Shorter windows are stretched to this length. */
  minMinutes: number;
  /** Longer windows are cut to this length. */
  maxMinutes: number;
  /** Windows closer than this are merged into one. */
  mergeGapMinutes: number;
  /** Keep at most this many a day (the most probable ones). */
  maxPerDay: number;
}

export interface LearnedScheduleDef {
  /** Short id, also the learner's use case id and the calendar event marker. */
  id: string;
  label: string;
  /** IANA zone of the house; "today" and the calendar are in this zone. */
  timeZone: string;
  /** HA calendar this use case writes, e.g. calendar.recirc_preheat. */
  calendar: string;
  /** Title of each calendar event. */
  eventSummary: string;
  /** Env var holding the mode; unset means defaultMode. */
  modeEnv: string;
  defaultMode: LearnedMode;
  rules: WindowRules;
  /** What this use case may write in HA (its calendar; services only if it ever needs one). */
  haPolicy: HaPolicy;
  /**
   * The HA automation that acts on the calendar in live mode. Checked every
   * night: on in shadow mode or off in live mode is reported, because then HA
   * does something other than what the mode says.
   */
  liveAutomation?: string;
  predictor: Predictor;
  ledger: Ledger;
  /** Extra lines for the weekly report from the week's scores (units, money...). */
  reportExtras?: (scores: DayScore[]) => string[];
}
