/**
 * Media pipeline doctor: Radarr / Sonarr health and download queue, Jellyfin
 * errors. Polls the apps' own APIs (no webhooks, nothing new exposed).
 * Each app is optional; the agent runs with whichever are configured.
 *
 * Env: RADARR_URL + RADARR_API_KEY, SONARR_URL + SONARR_API_KEY,
 *      JELLYFIN_URL + JELLYFIN_API_KEY (already used by the updater).
 *
 * Rules:
 *   - a health warning or error in Radarr / Sonarr (indexers, download client, disk space...)
 *   - a queue item with a warning or error (import failed or blocked, ...)
 *   - a queue item that hasn't moved in 6 h (stalled download)
 *   - Jellyfin activity-log errors in the last 2 h
 */
import type { Finding, MonitorDef, SenseContext, SenseResult } from '../monitor';
import { getJson } from '../http';

type Arr = 'radarr' | 'sonarr';

export interface ArrHealth {
  source: string;
  type: string;
  message: string;
}

export interface ArrQueueItem {
  id: number;
  title: string;
  status?: string;
  trackedDownloadStatus?: string;
  trackedDownloadState?: string;
  statusMessages?: Array<{ title?: string; messages?: string[] }>;
  errorMessage?: string;
  sizeleft?: number;
}

export interface JellyfinEntry {
  Id: number;
  Name: string;
  ShortOverview?: string;
  Severity: string;
  Date: string;
}

export interface MediaData {
  arr: Partial<Record<Arr, { health: ArrHealth[]; queue: ArrQueueItem[] }>>;
  jellyfin?: JellyfinEntry[];
}

interface MediaMemory {
  /** Per queue item: bytes left and since when unchanged. */
  queue?: Record<string, { sizeleft: number; since: string }>;
}

const STALL_MS = 6 * 3600_000;

const base = (url: string) => url.replace(/\/$/, '');

function configuredArrs(): Arr[] {
  return (['radarr', 'sonarr'] as const).filter((a) => process.env[`${a.toUpperCase()}_URL`] && process.env[`${a.toUpperCase()}_API_KEY`]);
}

const jellyfinConfigured = () => !!(process.env.JELLYFIN_URL && process.env.JELLYFIN_API_KEY);

export async function fetchMedia(now: Date): Promise<{ data: MediaData; blind: string[] }> {
  const data: MediaData = { arr: {} };
  const blind: string[] = [];
  for (const app of configuredArrs()) {
    const url = base(process.env[`${app.toUpperCase()}_URL`]!);
    const headers = { 'X-Api-Key': process.env[`${app.toUpperCase()}_API_KEY`]! };
    try {
      const [health, queue] = await Promise.all([
        getJson<ArrHealth[]>(`${url}/api/v3/health`, headers),
        getJson<{ records: ArrQueueItem[] }>(`${url}/api/v3/queue?pageSize=100`, headers),
      ]);
      data.arr[app] = { health, queue: queue.records ?? [] };
    } catch (err) {
      blind.push(`${app}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (jellyfinConfigured()) {
    const since = new Date(now.getTime() - 2 * 3600_000).toISOString();
    try {
      const r = await getJson<{ Items: JellyfinEntry[] }>(
        `${base(process.env.JELLYFIN_URL!)}/System/ActivityLog/Entries?limit=100&minDate=${encodeURIComponent(since)}`,
        { Authorization: `MediaBrowser Token="${process.env.JELLYFIN_API_KEY}"` },
      );
      data.jellyfin = r.Items ?? [];
    } catch (err) {
      blind.push(`jellyfin: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const sources = configuredArrs().length + (jellyfinConfigured() ? 1 : 0);
  if (sources > 0 && blind.length === sources) throw new Error(blind.join('; '));
  return { data, blind };
}

const label = { radarr: 'Radarr', sonarr: 'Sonarr' } as const;

export function mediaFindings(data: MediaData, mem: MediaMemory, now: Date): SenseResult {
  const findings: Finding[] = [];
  const context: string[] = [];
  const seenQueue = new Set<string>();
  mem.queue ??= {};

  for (const app of Object.keys(data.arr) as Arr[]) {
    const { health, queue } = data.arr[app]!;
    for (const h of health) {
      if (!/warning|error/i.test(h.type)) continue;
      findings.push({
        id: `${app}:health:${h.source}:${h.message.slice(0, 60)}`,
        severity: /error/i.test(h.type) ? 'alert' : 'warn',
        title: `${label[app]}: ${h.source}`,
        detail: h.message.slice(0, 300),
      });
    }
    context.push(`${label[app]} queue: ${queue.length} item(s).`);
    for (const q of queue) {
      const key = `${app}:${q.id}`;
      seenQueue.add(key);
      const status = (q.trackedDownloadStatus ?? '').toLowerCase();
      if (status === 'warning' || status === 'error') {
        const why =
          q.errorMessage ||
          (q.statusMessages ?? []).flatMap((m) => m.messages ?? [m.title ?? '']).filter(Boolean).join(' ') ||
          q.trackedDownloadState ||
          status;
        findings.push({
          id: `${app}:queue:${q.id}:${q.trackedDownloadState ?? status}`,
          severity: status === 'error' ? 'alert' : 'warn',
          title: `${label[app]}: "${q.title}" is stuck`.slice(0, 120),
          detail: `${q.trackedDownloadState ?? status}: ${why}`.slice(0, 300),
        });
      }
      if (typeof q.sizeleft === 'number' && q.sizeleft > 0 && q.status !== 'paused') {
        const prev = mem.queue[key];
        if (!prev || prev.sizeleft !== q.sizeleft) mem.queue[key] = { sizeleft: q.sizeleft, since: now.toISOString() };
        else if (now.getTime() - new Date(prev.since).getTime() >= STALL_MS) {
          findings.push({
            id: `${app}:stalled:${q.id}`,
            severity: 'warn',
            title: `${label[app]}: "${q.title}" hasn't moved in ${Math.round((now.getTime() - new Date(prev.since).getTime()) / 3600_000)} h`.slice(0, 120),
            detail: `${(q.sizeleft / 1e9).toFixed(1)} GB left, status ${q.status ?? 'unknown'}.`,
          });
        }
      }
    }
  }
  // Forget items that left the queue.
  for (const key of Object.keys(mem.queue)) {
    const app = key.split(':')[0] as Arr;
    if (data.arr[app] && !seenQueue.has(key)) delete mem.queue[key];
  }

  for (const e of data.jellyfin ?? []) {
    if (!/error/i.test(e.Severity)) continue;
    findings.push({
      id: `jellyfin:${e.Id}`,
      severity: 'warn',
      title: `Jellyfin: ${e.Name}`.slice(0, 120),
      detail: `${e.ShortOverview ?? ''} (${e.Date})`.trim().slice(0, 300),
    });
  }
  return { findings, context };
}

export const mediaDoctor: MonitorDef = {
  agent: 'media-doctor',
  missingConfig: () =>
    configuredArrs().length > 0 || jellyfinConfigured() ? null : 'RADARR_URL/RADARR_API_KEY, SONARR_URL/SONARR_API_KEY or JELLYFIN_URL/JELLYFIN_API_KEY',
  async sense({ now, memory }: SenseContext) {
    const { data, blind } = await fetchMedia(now);
    const result = mediaFindings(data, memory as MediaMemory, now);
    if (blind.length) result.context = [...(result.context ?? []), ...blind.map((b) => `Couldn't read ${b}`)];
    return result;
  },
  brainHint:
    'You watch a home media pipeline (Radarr for movies, Sonarr for TV, a download client, Jellyfin). ' +
    'Group related problems and name the likely common cause (an indexer down, the download client ' +
    'unreachable, a path mapping or permission problem, a full disk). One stuck download is a ' +
    'heads-up; many failing the same way is worth an alert.',
};
