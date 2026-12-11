/**
 * Chat tools over the home's long-term data and the learned schedules. Both
 * only read, so they're also on the cheap model's read-only tool list.
 */
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { formatResult, homedataConfigured, runUntrustedQuery, UnsafeQueryError } from '../../integrations/homedata/sql';
import { readStore } from '../../autonomy/state';
import { LEARNED_SCHEDULES } from '../../learned/use-cases';
import { renderLearnedStatus } from '../../learned/status';

export const queryHomeData = createTool({
  id: 'query-home-data',
  description: `Run ONE read-only SQL query (PostgreSQL 17 + TimescaleDB) over the home's long-term Home Assistant archive and return the rows.
Use for questions about the past: hot water use, recirculation, gas, who was home, trends since a date.
Schemas:
- features: derived views, start here. features.draws (one row per real hot-water draw; recirculation runs are masked out),
  features.slot_usage (per 15-minute slot), features.daily_hot_water (per day). Check columns first with
  SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'features' ORDER BY 1;
- ha: raw Home Assistant states written by Scribe (large; filter by entity_id and time, and aggregate).
- learner: learner.daily_scores, one row per scored day of a learned schedule (hit rate, misses, wasted windows, gas).
Entities of interest: sensor.navien_water_flow, binary_sensor.navien_boiler_active, binary_sensor.navien_recirculation_running,
sensor.navien_outlet_temp, sensor.navien_inlet_temp, sensor.navien_gas_total (CCF, cumulative), person.atomos, person.ivori.
Rules: a single SELECT or WITH ... SELECT, no comments, no semicolons in the middle. At most 200 rows come back and the query is
stopped after 10 s: aggregate in SQL (date_trunc, time_bucket, count, sum, avg) instead of pulling raw rows. Times are timestamptz;
use AT TIME ZONE 'America/Denver' for local days and hours.`,
  inputSchema: z.object({
    sql: z.string().min(1).max(4000).describe('One read-only SELECT query'),
  }),
  outputSchema: z.object({ ok: z.boolean(), result: z.string() }),
  execute: async ({ sql }) => {
    if (!homedataConfigured()) return { ok: false, result: 'The home data archive is not connected (HOMEDATA_PG_URL is not set).' };
    try {
      return { ok: true, result: formatResult(await runUntrustedQuery(sql)) };
    } catch (err) {
      if (err instanceof UnsafeQueryError) return { ok: false, result: `Refused: ${err.message}` };
      return { ok: false, result: `Query failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  },
});

export const learnedScheduleStatus = createTool({
  id: 'learned-schedule-status',
  description:
    "Status of the learned Home Assistant schedules (e.g. hot water preheat): mode (shadow = calendar only, live = HA acts on it), today's planned windows, yesterday's score and any warning.",
  inputSchema: z.object({}),
  outputSchema: z.object({ status: z.string() }),
  execute: async () => ({ status: renderLearnedStatus(LEARNED_SCHEDULES, readStore()).join('\n') }),
});
