/**
 * Tower sentinel: health of the Unraid server itself, read through the Unraid
 * GraphQL API (the same API key the updater uses). READ-ONLY, permanently: it
 * only sends queries, never mutations.
 *
 * Rules:
 *   - array not started; a disk not DISK_OK; a disk's error count went up
 *   - disk temperature at Unraid's warning / critical threshold
 *   - a cache pool ≥ 80 % (warn) / ≥ 90 % (alert), or on course to hit 90 % within 48 h
 *   - a finished parity check with errors, a failed one, or one much slower than usual
 *   - unread Unraid warning / alert notifications, unless Unraid has since
 *     posted that it "returned to normal" (e.g. docker.img filling up for a
 *     minute while an update pulls a big image). A warning younger than
 *     NOTIFICATION_SETTLE_MIN waits for the next check, so a clear can arrive.
 *   - UPS not on mains, or its battery needs replacing
 *
 * The Appdata Backup plugin posts "[AppdataBackup] Error!" the moment one step
 * fails, while the run is still going, and "Backup done" when it ends. Its
 * error waits for that end notice (up to BACKUP_RUN_MAX_MIN), so the report
 * can say whether the run finished, instead of sounding like the backup died.
 *
 * Notifications are reported once while they stay unread, not every day.
 * Fix Common Problems' notification only says "warnings found", so its last
 * scan (errors.json, mounted read only) is read instead and each warning
 * becomes its own finding. Its "update available" lines are left out: the
 * update agent handles containers, and plugin updates aren't problems.
 *
 * Each part is a separate query, so a field an older Unraid API doesn't have
 * only blinds that part (it's listed in the brain's context as a gap, not a
 * fault). The UPS query fails on a server with no UPS, so a failed UPS read
 * is left out of the brain's context: otherwise it reports a "UPS failure".
 */
import { readFileSync, statSync } from 'node:fs';
import type { MonitorDef, Finding, SenseContext, SenseResult } from '../monitor';
import { unraidQuery } from '../http';

interface ArrayDisk {
  name: string | null;
  status: string | null;
  temp: number | null;
  numErrors: string | number | null;
  fsSize: string | number | null;
  fsUsed: string | number | null;
  warning: number | null;
  critical: number | null;
  rotational: boolean | null;
}

/** Fix Common Problems' last scan, as the plugin writes it. */
export interface FcpScan {
  errors: Array<{ error: string; suggestion?: string }> | null;
  warnings: Array<{ error: string; suggestion?: string }> | null;
  /** When the scan ran (the file's mtime). */
  scannedAt?: string;
}

export function fcpScanPath(): string {
  return process.env.FCP_ERRORS_PATH ?? '/host/fix-common-problems/errors.json';
}

/** The last Fix Common Problems scan, or null when it can't be read (not mounted, no scan yet). */
export function readFcpScan(path = fcpScanPath()): FcpScan | null {
  try {
    const scan = JSON.parse(readFileSync(path, 'utf8')) as FcpScan;
    return { errors: scan.errors ?? null, warnings: scan.warnings ?? null, scannedAt: statSync(path).mtime.toISOString() };
  } catch {
    return null;
  }
}

/** HTML from the plugin (bold names, buttons, links) to plain text. */
export function fcpText(html: string): string {
  return html
    .replace(/<input[^>]*>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/More Information/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Update nags the plugin counts as warnings: containers (the update agent's job) and plugins. */
const FCP_UPDATE_NAG = /has an update available|is not up to date/i;

const isFcpNotification = (n: { id: string; title: string }) => /fix.common.problems/i.test(`${n.id} ${n.title}`);

export interface TowerData {
  array?: {
    state: string;
    parityCheckStatus?: { status: string; running: boolean | null; progress: number | null; errors: number | null } | null;
    parities: ArrayDisk[];
    disks: ArrayDisk[];
    caches: ArrayDisk[];
  };
  parityHistory?: Array<{ date: string | null; duration: number | null; errors: number | null; status: string }>;
  notifications?: Array<{ id: string; title: string; subject: string; description: string; importance: string; timestamp: string | null }>;
  ups?: Array<{ name: string; status: string; battery: { chargeLevel: number; health: string } }>;
  /** Fix Common Problems' last scan, read from disk (not the API). */
  fcp?: FcpScan | null;
}

/** Minutes a WARNING notification waits for Unraid's own "returned to normal" before it counts. */
export const NOTIFICATION_SETTLE_MIN = 5;

/** Longest an Appdata Backup error waits for the run's end notice before it is reported anyway. */
export const BACKUP_RUN_MAX_MIN = 180;

type Notification = NonNullable<TowerData['notifications']>[number];

const isAppdataBackup = (n: Notification) => /appdata.?backup/i.test(`${n.title} ${n.subject}`);
const BACKUP_FINISHED = /backup (done|finished|complete)/i;

/** The Appdata Backup notice that ended the run this error came from: the first "done" after it. */
function backupFinish(n: Notification, all: Notification[]): Notification | undefined {
  const at = n.timestamp ? Date.parse(n.timestamp) : NaN;
  if (!Number.isFinite(at)) return undefined;
  return all
    .filter(
      (m) =>
        m !== n &&
        isAppdataBackup(m) &&
        BACKUP_FINISHED.test(`${m.subject} ${m.description}`) &&
        m.timestamp !== null &&
        Date.parse(m.timestamp) > at,
    )
    .sort((a, b) => Date.parse(a.timestamp!) - Date.parse(b.timestamp!))[0];
}

/** Unraid's "returned to normal" notices, e.g. "Docker image disk utilization returned to normal level". */
const CLEARED = /returned to normal|back to normal/i;

/** The later notice that says this warning is over: same description, newer, and says it is normal again. */
function clearedBy(n: Notification, all: Notification[]): Notification | undefined {
  const at = n.timestamp ? Date.parse(n.timestamp) : NaN;
  if (!Number.isFinite(at) || !n.description) return undefined;
  return all.find(
    (m) =>
      m !== n &&
      m.description === n.description &&
      CLEARED.test(`${m.subject} ${m.title}`) &&
      m.timestamp !== null &&
      Date.parse(m.timestamp) > at,
  );
}

const DISK_FIELDS = 'name status temp numErrors fsSize fsUsed warning critical rotational';

export async function fetchTower(): Promise<{ data: TowerData; blind: string[] }> {
  const data: TowerData = {};
  const blind: string[] = [];
  const part = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      blind.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  await part('array', async () => {
    const r = await unraidQuery<{ array: TowerData['array'] }>(
      `query { array { state parityCheckStatus { status running progress errors } parities { ${DISK_FIELDS} } disks { ${DISK_FIELDS} } caches { ${DISK_FIELDS} } } }`,
    );
    data.array = r.array;
  });
  await part('parity history', async () => {
    const r = await unraidQuery<{ parityHistory: TowerData['parityHistory'] }>(
      'query { parityHistory { date duration errors status } }',
    );
    data.parityHistory = r.parityHistory;
  });
  await part('notifications', async () => {
    const r = await unraidQuery<{ notifications: { list: TowerData['notifications'] } }>(
      'query { notifications { list(filter: { type: UNREAD, offset: 0, limit: 50 }) { id title subject description importance timestamp } } }',
    );
    data.notifications = r.notifications.list;
  });
  await part('ups', async () => {
    const r = await unraidQuery<{ upsDevices: TowerData['ups'] }>(
      'query { upsDevices { name status battery { chargeLevel health } } }',
    );
    data.ups = r.upsDevices;
  });
  if (blind.length === 4) throw new Error(blind[0]);
  return { data, blind };
}

const num = (v: string | number | null | undefined) => (v === null || v === undefined || v === '' ? null : Number(v));

interface TowerMemory {
  /** Disk error counts last seen (the baseline for "went up"). */
  errors?: Record<string, number>;
  /** Cache fill samples, at most one an hour, last 2 days. */
  cache?: Record<string, Array<{ at: string; pct: number }>>;
}

/** Turn API data into findings. Updates `memory` (baselines). Pure apart from that. */
export function towerFindings(data: TowerData, mem: TowerMemory, now: Date): SenseResult {
  const findings: Finding[] = [];
  const context: string[] = [];
  const add = (f: Finding) => findings.push(f);

  const array = data.array;
  if (array) {
    if (array.state !== 'STARTED') {
      add({ id: `array:${array.state}`, severity: 'alert', title: 'Array is not started', detail: `State: ${array.state}.` });
    }
    const pc = array.parityCheckStatus;
    if (pc?.running) context.push(`A parity check is running (${pc.progress ?? '?'}% done, ${pc.errors ?? 0} errors so far).`);

    const all = [...array.parities, ...array.disks, ...array.caches];
    mem.errors ??= {};
    for (const d of all) {
      const name = d.name ?? 'unknown';
      if (d.status && d.status !== 'DISK_OK' && d.status !== 'DISK_NP') {
        add({ id: `disk:${name}:status:${d.status}`, severity: 'alert', title: `${name} is ${d.status.replace('DISK_', '').toLowerCase()}`, detail: `Unraid reports ${name} as ${d.status}.` });
      }
      const errs = num(d.numErrors);
      if (errs !== null) {
        const before = mem.errors[name];
        if (before !== undefined && errs > before) {
          add({ id: `disk:${name}:errors:${errs}`, severity: 'alert', title: `${name} has new I/O errors`, detail: `Error count went from ${before} to ${errs}.` });
        }
        // A reset (reboot / stats cleared) lowers the count; keep the new baseline.
        mem.errors[name] = errs;
      }
      if (d.temp !== null && d.temp !== undefined) {
        const warnAt = d.warning ?? (d.rotational === false ? 65 : 50);
        const critAt = d.critical ?? (d.rotational === false ? 75 : 55);
        if (d.temp >= critAt) add({ id: `disk:${name}:temp:crit`, severity: 'alert', title: `${name} is too hot`, detail: `${d.temp} °C (critical at ${critAt} °C).` });
        else if (d.temp >= warnAt) add({ id: `disk:${name}:temp:warn`, severity: 'warn', title: `${name} is running hot`, detail: `${d.temp} °C (warning at ${warnAt} °C).` });
      }
    }

    mem.cache ??= {};
    for (const c of array.caches) {
      const size = num(c.fsSize);
      const used = num(c.fsUsed);
      if (!size || used === null || !c.name) continue;
      const pct = (used / size) * 100;
      const samples = (mem.cache[c.name] ??= []);
      const last = samples[samples.length - 1];
      if (!last || now.getTime() - new Date(last.at).getTime() >= 3600_000) samples.push({ at: now.toISOString(), pct });
      mem.cache[c.name] = samples.slice(-48);
      if (pct >= 90) {
        add({ id: `cache:${c.name}:90`, severity: 'alert', title: `${c.name} is ${pct.toFixed(0)}% full`, detail: 'Over 90%; new writes may fail or spill to the array.' });
      } else if (pct >= 80) {
        add({ id: `cache:${c.name}:80`, severity: 'warn', title: `${c.name} is ${pct.toFixed(0)}% full`, detail: 'Over 80%.' });
      } else {
        const hours = hoursToFull(mem.cache[c.name], 90);
        if (hours !== null && hours <= 48) {
          add({ id: `cache:${c.name}:trend`, severity: 'warn', title: `${c.name} will be 90% full in ~${Math.round(hours)} h`, detail: `${pct.toFixed(0)}% now and climbing.` });
        }
      }
    }
  }

  const history = (data.parityHistory ?? []).filter((h) => h.date).sort((a, b) => b.date!.localeCompare(a.date!));
  const latest = history[0];
  if (latest) {
    if ((latest.errors ?? 0) > 0) {
      add({ id: `parity:${latest.date}:errors`, severity: 'alert', title: 'Last parity check found errors', detail: `${latest.errors} errors on ${latest.date}.` });
    }
    if (latest.status === 'FAILED') {
      add({ id: `parity:${latest.date}:failed`, severity: 'alert', title: 'Last parity check failed', detail: `On ${latest.date}.` });
    }
    const previous = history.slice(1, 6).map((h) => h.duration ?? 0).filter((d) => d > 0).sort((a, b) => a - b);
    const median = previous.length >= 3 ? previous[Math.floor(previous.length / 2)] : null;
    if (median && (latest.duration ?? 0) > median * 1.5 && latest.status === 'COMPLETED') {
      add({
        id: `parity:${latest.date}:slow`,
        severity: 'warn',
        title: 'Last parity check was unusually slow',
        detail: `${hrs(latest.duration!)} vs a usual ${hrs(median)}. A slow disk can show up here first.`,
      });
    }
  }

  const notifications = data.notifications ?? [];
  for (const n of notifications) {
    if (n.importance === 'INFO' || CLEARED.test(`${n.subject} ${n.title}`)) continue;
    // An old unread backlog isn't news; only the last week counts.
    const ts = n.timestamp ? Date.parse(n.timestamp) : NaN;
    if (Number.isFinite(ts) && now.getTime() - ts > 7 * 24 * 3600_000) continue;
    const clear = clearedBy(n, notifications);
    if (clear) {
      context.push(`Unraid: "${n.subject || n.title}" at ${n.timestamp}, back to normal by ${clear.timestamp}.`);
      continue;
    }
    // Give a fresh warning a few minutes for Unraid to post that it cleared.
    if (n.importance !== 'ALERT' && Number.isFinite(ts) && now.getTime() - ts < NOTIFICATION_SETTLE_MIN * 60_000) continue;
    if (isFcpNotification(n) && data.fcp) {
      fcpFindings(data.fcp, add, context);
      continue;
    }
    let detail = n.description;
    if (isAppdataBackup(n)) {
      const finish = backupFinish(n, notifications);
      if (!finish) {
        // Still running (or it died without a word): wait for the end notice, within reason.
        if (Number.isFinite(ts) && now.getTime() - ts < BACKUP_RUN_MAX_MIN * 60_000) continue;
        detail += ` No "backup done" notice followed within ${BACKUP_RUN_MAX_MIN / 60} h, so the run may not have finished.`;
      } else {
        detail += ` The run still finished ("${finish.description}" at ${finish.timestamp}); the error is about part of it, see the backup log.`;
      }
    }
    add({
      id: `notification:${n.id}`,
      severity: n.importance === 'ALERT' ? 'alert' : 'warn',
      title: `Unraid: ${n.subject || n.title}`.slice(0, 120),
      detail: detail.slice(0, 300),
      once: true,
    });
  }

  for (const u of data.ups ?? []) {
    if (!/^online/i.test(u.status)) {
      add({ id: `ups:${u.name}:${u.status}`, severity: 'alert', title: `UPS: ${u.status}`, detail: `${u.name}, battery ${u.battery.chargeLevel}%.` });
    }
    if (/replace/i.test(u.battery.health)) {
      add({ id: `ups:${u.name}:battery`, severity: 'warn', title: 'UPS battery needs replacing', detail: u.name });
    }
  }

  return { findings, context };
}

/** One finding per Fix Common Problems error or warning, update nags left out. */
function fcpFindings(scan: FcpScan, add: (f: Finding) => void, context: string[]): void {
  const items = [
    ...(scan.errors ?? []).map((e) => ({ ...e, severity: 'alert' as const })),
    ...(scan.warnings ?? []).map((e) => ({ ...e, severity: 'warn' as const })),
  ];
  let nags = 0;
  for (const item of items) {
    const text = fcpText(item.error);
    if (!text) continue;
    if (FCP_UPDATE_NAG.test(text)) {
      nags++;
      continue;
    }
    const suggestion = item.suggestion ? fcpText(item.suggestion) : '';
    add({
      id: `fcp:${text}`.slice(0, 200),
      severity: item.severity,
      title: `Fix Common Problems: ${text}`.slice(0, 160),
      detail: (suggestion ? `Suggested fix: ${suggestion}` : 'Details in Settings → User Utilities → Fix Common Problems.').slice(0, 300),
      once: true,
    });
  }
  const when = scan.scannedAt ? ` (scan of ${scan.scannedAt.slice(0, 16)} UTC)` : '';
  if (nags) context.push(`Fix Common Problems also lists ${nags} plugin/container update(s)${when}; not problems, left out.`);
}

function hrs(seconds: number): string {
  return `${(seconds / 3600).toFixed(1)} h`;
}

/** Hours until `target`% from the trend over the last day, or null when flat or falling. */
export function hoursToFull(samples: Array<{ at: string; pct: number }>, target: number): number | null {
  if (samples.length < 6) return null;
  const last = samples[samples.length - 1];
  const dayAgo = new Date(last.at).getTime() - 24 * 3600_000;
  const first = samples.find((s) => new Date(s.at).getTime() >= dayAgo) ?? samples[0];
  const spanH = (new Date(last.at).getTime() - new Date(first.at).getTime()) / 3600_000;
  if (spanH < 6) return null;
  const rate = (last.pct - first.pct) / spanH;
  if (rate <= 0.05) return null;
  return (target - last.pct) / rate;
}

export const towerSentinel: MonitorDef = {
  agent: 'tower-sentinel',
  missingConfig: () => (process.env.UNRAID_API_URL && process.env.UNRAID_API_KEY ? null : 'UNRAID_API_URL / UNRAID_API_KEY'),
  async sense({ now, memory }: SenseContext) {
    const { data, blind } = await fetchTower();
    data.fcp = readFcpScan();
    const result = towerFindings(data, memory as TowerMemory, now);
    // No UPS = the UPS query fails. That's not news, and the brain reads it as a UPS fault.
    const gaps = blind.filter((b) => !b.startsWith('ups:'));
    if (gaps.length) result.context = [...(result.context ?? []), ...gaps.map((b) => `Couldn't read ${b} (a gap in this check, not a fault on Tower)`)];
    return result;
  },
  brainHint:
    'You watch an Unraid home server (Tower). Judge how serious the new findings are together: ' +
    'a disk with new errors plus a slow parity check is more urgent than either alone; a single ' +
    'notification about a plugin update is not urgent. Alert for anything that risks data or ' +
    'uptime. Only report problems listed under the findings: never infer a fault from context ' +
    'or from something not mentioned (for example, say nothing about a UPS unless a finding is ' +
    'about one). You can only report; never suggest that you will change anything yourself.',
};
