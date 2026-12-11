import { MastraCompositeStore } from '@mastra/core/storage';
import { DuckDBStore } from '@mastra/duckdb';
import { LibSQLStore } from '@mastra/libsql';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

// Resolve relative to this file (src/mastra/storage.ts) so the DB always lands
// at the project root — stable regardless of what process.cwd() is at runtime.
const PROJECT_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const DB_URL = process.env.DATABASE_URL ?? `file:${resolve(PROJECT_ROOT, 'mastra.db')}`;

/**
 * Where traces and metrics go. Defaults to a DuckDB file next to the LibSQL
 * file (`file:/data/mastra.db` → `/data/mastra-observability.duckdb`).
 * `:memory:` keeps them in memory only (tests).
 */
export function observabilityDbPath(env: NodeJS.ProcessEnv = process.env, dbUrl = DB_URL): string {
  if (env.OBSERVABILITY_DB_PATH) return env.OBSERVABILITY_DB_PATH;
  const file = dbUrl.startsWith('file:') ? dbUrl.slice('file:'.length) : '';
  if (!file || file.startsWith(':memory:')) return ':memory:';
  return resolve(dirname(file), 'mastra-observability.duckdb');
}

const OBSERVABILITY_DB_PATH = observabilityDbPath();

/**
 * LibSQL for everything (memory, workflows, schedules…) except observability.
 *
 * Observability (traces, spans, cost and token metrics) goes to DuckDB because
 * LibSQL stores traces but can't answer metric queries. TokenCostControl on the
 * chat agent and Studio's Metrics page (cost per model) both need those
 * queries; with LibSQL alone the cost limits would silently never trip.
 */
export const storage = new MastraCompositeStore({
  id: 'mastra-storage',
  default: new LibSQLStore({ id: 'mastra-libsql', url: DB_URL }),
  domains: {
    // Small, single-process workload: keep DuckDB's footprint modest.
    observability: new DuckDBStore({ id: 'mastra-duckdb', path: OBSERVABILITY_DB_PATH, memoryLimit: '256MB', threads: 2 })
      .observability,
  },
  // Studio's dashboards go back 30 days at most, and the chat cost limits look
  // back 24 hours. Older telemetry is deleted by pruneObservability().
  retention: {
    observability: {
      spans: { maxAge: '30d' },
      metrics: { maxAge: '30d' },
      logs: { maxAge: '30d' },
    },
  },
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** Delete telemetry older than the retention above, now and then once a day. */
export function startObservabilityPruning(): void {
  if (OBSERVABILITY_DB_PATH === ':memory:') return;
  const prune = () =>
    storage.prune().catch((err: unknown) => {
      console.warn('[storage] pruning old traces failed:', err instanceof Error ? err.message : err);
    });
  setTimeout(prune, 60_000).unref();
  setInterval(prune, DAY_MS).unref();
}
