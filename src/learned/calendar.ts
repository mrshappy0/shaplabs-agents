/**
 * Write a day's windows to a use case's HA calendar, replacing the ones
 * written before for that day. Only events carrying this use case's marker are
 * touched; anything a person added to the calendar stays.
 */
import type { HaClient } from '../integrations/home-assistant/client';
import { isoInZone, localDayBounds } from './time';
import type { LearnedScheduleDef, TimeWindow } from './types';

/** Marker in the event description that says "Mastra wrote this, for this use case". */
export const eventMarker = (useCaseId: string) => `[learned:${useCaseId}]`;

export interface CalendarWriteResult {
  removed: number;
  added: number;
}

export async function replaceDayOnCalendar(
  ha: HaClient,
  def: Pick<LearnedScheduleDef, 'id' | 'calendar' | 'eventSummary' | 'timeZone'>,
  date: string,
  windows: TimeWindow[],
  meta: { mode: string; model: string },
): Promise<CalendarWriteResult> {
  const { start, end } = localDayBounds(def.timeZone, date);
  const marker = eventMarker(def.id);

  const existing = await ha.calendarEvents(def.calendar, start, end);
  const ours = existing.filter((e) => e.uid && (e.description ?? '').includes(marker));
  for (const e of ours) await ha.deleteCalendarEvent(def.calendar, e.uid!);

  for (const w of windows) {
    const p = w.probability === undefined ? '' : ` p=${w.probability.toFixed(2)}`;
    await ha.createCalendarEvent(def.calendar, {
      summary: def.eventSummary,
      description: `${marker} mode=${meta.mode} model=${meta.model}${p}`,
      start: isoInZone(def.timeZone, w.start),
      end: isoInZone(def.timeZone, w.end),
    });
  }
  return { removed: ours.length, added: windows.length };
}
