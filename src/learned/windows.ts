/**
 * Window rules: pure functions that turn a predictor's raw windows into the
 * ones written to the calendar. Same rules for every use case, different numbers.
 */
import type { TimeWindow, WindowRules } from './types';

const MIN = 60_000;

/**
 * Filter, lead, stretch, merge, cut, cap and clip to [dayStart, dayEnd).
 * Returns windows sorted by start, never overlapping.
 */
export function applyWindowRules(raw: TimeWindow[], rules: WindowRules, dayStart: Date, dayEnd: Date): TimeWindow[] {
  const lo = dayStart.getTime();
  const hi = dayEnd.getTime();

  // 1. Valid, probable enough, shifted by the lead, stretched to the minimum.
  let ws = raw
    .filter((w) => Number.isFinite(w.start.getTime()) && Number.isFinite(w.end.getTime()) && w.end > w.start)
    .filter((w) => w.probability === undefined || w.probability >= rules.minProbability)
    .map((w) => {
      const start = w.start.getTime() - rules.leadMinutes * MIN;
      const end = Math.max(w.end.getTime(), start + rules.minMinutes * MIN);
      return { start, end, probability: w.probability };
    })
    .sort((a, b) => a.start - b.start);

  // 2. Merge overlapping or close ones; the merged window keeps the higher probability.
  const merged: typeof ws = [];
  for (const w of ws) {
    const last = merged[merged.length - 1];
    if (last && w.start - last.end <= rules.mergeGapMinutes * MIN) {
      last.end = Math.max(last.end, w.end);
      last.probability = maxProb(last.probability, w.probability);
    } else {
      merged.push({ ...w });
    }
  }

  // 3. Cut to the maximum length, clip to the day, drop what's left empty.
  ws = merged
    .map((w) => ({ ...w, end: Math.min(w.end, w.start + rules.maxMinutes * MIN) }))
    .map((w) => ({ ...w, start: Math.max(w.start, lo), end: Math.min(w.end, hi) }))
    .filter((w) => w.end - w.start >= MIN);

  // 4. At most maxPerDay, the most probable first (unknown probability ranks last), back in time order.
  if (ws.length > rules.maxPerDay) {
    ws = [...ws]
      .sort((a, b) => (b.probability ?? -1) - (a.probability ?? -1) || a.start - b.start)
      .slice(0, rules.maxPerDay)
      .sort((a, b) => a.start - b.start);
  }

  return ws.map((w) => ({
    start: new Date(w.start),
    end: new Date(w.end),
    ...(w.probability === undefined ? {} : { probability: w.probability }),
  }));
}

function maxProb(a?: number, b?: number): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

/** Total minutes covered by the windows. */
export function windowMinutes(ws: TimeWindow[]): number {
  return Math.round(ws.reduce((sum, w) => sum + (w.end.getTime() - w.start.getTime()), 0) / MIN);
}
