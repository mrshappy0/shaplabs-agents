import { describe, expect, it } from 'vitest';
import { applyWindowRules, windowMinutes } from '../../src/learned/windows';
import { addDays, isoInZone, localDate, localDayBounds, localMidnight } from '../../src/learned/time';
import type { WindowRules } from '../../src/learned/types';

const TZ = 'America/Denver';
const rules: WindowRules = { minProbability: 0.3, leadMinutes: 5, minMinutes: 10, maxMinutes: 60, mergeGapMinutes: 15, maxPerDay: 3 };
const day = localDayBounds(TZ, '2026-12-27');
const at = (hhmm: string) => new Date(`2026-12-27T${hhmm}:00-07:00`);
const w = (s: string, e: string, probability?: number) => ({ start: at(s), end: at(e), probability });
const show = (ws: { start: Date; end: Date }[]) => ws.map((x) => `${isoInZone(TZ, x.start).slice(11, 16)}-${isoInZone(TZ, x.end).slice(11, 16)}`);

describe('time helpers', () => {
  it('finds local midnight across DST', () => {
    expect(localMidnight(TZ, '2026-12-27').toISOString()).toBe('2026-12-27T07:00:00.000Z');
    expect(localMidnight(TZ, '2026-07-04').toISOString()).toBe('2026-07-04T06:00:00.000Z');
    // Spring forward (2026-03-08): a 23-hour day.
    const b = localDayBounds(TZ, '2026-03-08');
    expect((b.end.getTime() - b.start.getTime()) / 3600_000).toBe(23);
  });

  it('formats ISO with the zone offset and reads local dates', () => {
    expect(isoInZone(TZ, new Date('2026-12-27T13:15:00Z'))).toBe('2026-12-27T06:15:00-07:00');
    expect(isoInZone(TZ, new Date('2026-07-04T12:00:00Z'))).toBe('2026-07-04T06:00:00-06:00');
    expect(localDate(TZ, new Date('2026-12-27T05:00:00Z'))).toBe('2026-12-26');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('applyWindowRules', () => {
  it('leads, stretches, merges and drops improbable windows', () => {
    const out = applyWindowRules(
      [w('06:15', '06:20', 0.9), w('06:30', '06:45', 0.6), w('12:00', '12:05', 0.1), w('19:00', '19:30')],
      rules,
      day.start,
      day.end,
    );
    // 06:10–06:20 (stretched to 10 min) and 06:25–06:45 are 5 min apart → merged.
    expect(show(out)).toEqual(['06:10-06:45', '18:55-19:30']);
    expect(out[0].probability).toBe(0.9);
    expect(out[1].probability).toBeUndefined();
    expect(windowMinutes(out)).toBe(70);
  });

  it('cuts long windows, clips to the day and keeps the most probable', () => {
    const out = applyWindowRules(
      [w('00:02', '03:00', 0.5), w('08:00', '08:10', 0.4), w('12:00', '12:10', 0.95), w('18:00', '18:10', 0.8), w('21:00', '21:10', 0.35)],
      rules,
      day.start,
      day.end,
    );
    expect(show(out)).toEqual(['00:00-00:57', '11:55-12:10', '17:55-18:10']);
  });

  it('ignores broken windows', () => {
    expect(applyWindowRules([{ start: new Date('nope'), end: at('06:00') }, w('07:00', '06:00', 0.9)], rules, day.start, day.end)).toEqual([]);
  });
});
