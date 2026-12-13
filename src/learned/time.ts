/**
 * Local-date helpers for the learned schedules. A use case lives in one IANA
 * time zone (the house's), while the scheduler and the container run in UTC.
 */

/** Offset of `timeZone` from UTC at `at`, in minutes (Denver in winter: -420). */
export function zoneOffsetMin(timeZone: string, at: Date): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

/** The local date (YYYY-MM-DD) of `at` in `timeZone`. */
export function localDate(timeZone: string, at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** UTC instant of local midnight starting `date` in `timeZone` (DST-safe). */
export function localMidnight(timeZone: string, date: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  // Two passes: the offset at the guess, then at the corrected instant.
  let t = guess - zoneOffsetMin(timeZone, new Date(guess)) * 60_000;
  t = guess - zoneOffsetMin(timeZone, new Date(t)) * 60_000;
  return new Date(t);
}

/** [start, end) of a local day as UTC instants. 23 or 25 hours on DST days. */
export function localDayBounds(timeZone: string, date: string): { start: Date; end: Date } {
  return { start: localMidnight(timeZone, date), end: localMidnight(timeZone, addDays(date, 1)) };
}

/** YYYY-MM-DD plus n days (calendar arithmetic, no time zone). */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** "06:15" in `timeZone`. */
export function localClock(timeZone: string, at: Date): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

/** ISO 8601 with the zone's offset, e.g. 2026-12-27T06:15:00-07:00 (what HA's calendar API expects). */
export function isoInZone(timeZone: string, at: Date): string {
  const off = zoneOffsetMin(timeZone, at);
  const local = new Date(at.getTime() + off * 60_000).toISOString().slice(0, 19);
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}
