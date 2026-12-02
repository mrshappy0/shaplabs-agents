/**
 * Run log for the Docker update feature.
 *
 * Every event goes to two places:
 *   - stdout, one readable line: `docker logs mastra` (Unraid already rotates
 *     these at 50 MB, but they are lost whenever the container is recreated,
 *     which every deploy does);
 *   - a JSON-lines file next to the app's other runtime data
 *     (prod: /data/logs/docker-updates.log, i.e. /mnt/user/appdata/mastra/logs),
 *     which survives deploys. It rotates itself at 1 MB and keeps 5 files
 *     (about 6 MB at most).
 *
 * Override the file with UPDATE_LOG_PATH. Logging never throws.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UPDATE_LOG_LIMITS = { maxBytes: 1024 * 1024, keep: 5 };

const PROJECT_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** Directory for runtime data: /data in prod (next to discord-pending.json), the project root in dev. */
export function dataDir(): string {
  return process.env.DISCORD_PENDING_PATH ? dirname(process.env.DISCORD_PENDING_PATH) : PROJECT_ROOT;
}

export function updateLogPath(): string {
  if (process.env.UPDATE_LOG_PATH) return process.env.UPDATE_LOG_PATH;
  return resolve(dataDir(), 'logs', 'docker-updates.log');
}

function rotate(path: string): void {
  if (!existsSync(path) || statSync(path).size < UPDATE_LOG_LIMITS.maxBytes) return;
  const { keep } = UPDATE_LOG_LIMITS;
  rmSync(`${path}.${keep - 1}`, { force: true });
  for (let i = keep - 2; i >= 1; i--) {
    if (existsSync(`${path}.${i}`)) renameSync(`${path}.${i}`, `${path}.${i + 1}`);
  }
  renameSync(path, `${path}.1`);
}

export type Field = string | number | boolean | null | undefined | string[];

function fmt(v: Field): string {
  if (Array.isArray(v)) return v.join(',');
  const s = String(v);
  return /\s|=/.test(s) ? JSON.stringify(s) : s;
}

/**
 * Write one event to stdout (`[prefix] event k=v ...`) and as a JSON line to `path`.
 * Never throws: a full or read-only disk must not break the caller.
 */
export function appendLogLine(path: string, prefix: string, event: string, fields: Record<string, Field> = {}): void {
  const at = new Date().toISOString();
  // `at` and `event` belong to the line itself; a field with either name must not overwrite them.
  const pairs = Object.entries(fields).filter(
    ([k, v]) => k !== 'at' && k !== 'event' && v !== undefined && v !== null && v !== '',
  );
  try {
    console.log(`[${prefix}] ${event} ${pairs.map(([k, v]) => `${k}=${fmt(v)}`).join(' ')}`.trimEnd());
  } catch {
    // ignore
  }
  try {
    mkdirSync(dirname(path), { recursive: true });
    rotate(path);
    appendFileSync(path, JSON.stringify({ at, event, ...Object.fromEntries(pairs) }) + '\n');
  } catch {
    // ignore
  }
}

/** Log one event, e.g. updateLog('apply.container', { container: 'radarr', result: 'updated', ms: 41000 }). */
export function updateLog(event: string, fields: Record<string, Field> = {}): void {
  appendLogLine(updateLogPath(), 'docker-update', event, fields);
}
