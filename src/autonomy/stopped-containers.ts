/**
 * Containers that are off and probably shouldn't be: a daily reminder until
 * they run again. The post-update watchdog says it once when a container
 * doesn't come back after an update; this keeps saying it, and also covers a
 * container that was stopped for any other reason and forgotten.
 *
 * The watchdog's 30-min heartbeat feeds it the container list. Rules only, no
 * LLM, so nothing can decide the reminder isn't worth sending. The first one
 * waits STOPPED_GRACE_MS, because Appdata Backup and updates stop containers
 * for a while.
 *
 * Never mentioned: containers kept off on purpose (KEEP_STOPPED_CONTAINERS)
 * and those the owner told the watchdog to ignore (`container:<name>`).
 *
 * Report only: it never starts a container.
 */
import { postAlert } from './budget';
import { isIgnored } from './ignores';
import { updateStore } from './state';

/** How long a container must be off before the first reminder. */
export const STOPPED_GRACE_MS = 2 * 60 * 60_000;

/** Between reminders: a day, less some slack so it lands on the same heartbeat every day. */
export const STOPPED_REMIND_MS = 24 * 60 * 60_000 - 5 * 60_000;

const DEFAULT_KEEP_STOPPED = 'code,iperf3';

export interface ContainerState {
  name: string;
  state: string;
  status: string;
}

export interface StoppedReminder {
  container: string;
  since: string;
  status: string;
}

/** Containers the owner keeps off on purpose. */
export function keepStopped(): Set<string> {
  const raw = process.env.KEEP_STOPPED_CONTAINERS || DEFAULT_KEEP_STOPPED;
  return new Set(raw.split(',').map((n) => n.trim().toLowerCase()).filter(Boolean));
}

/**
 * Record which containers are off, and return the ones to mention now: all that
 * are past the grace time, as soon as one of them is due, so one message a day
 * covers them all. The ones returned count as reminded.
 */
export function stoppedReminders(containers: ContainerState[], now = new Date()): StoppedReminder[] {
  const keep = keepStopped();
  return updateStore((store) => {
    const before = store.stopped ?? {};
    const stopped: typeof before = {};
    const past: StoppedReminder[] = [];
    let due = false;
    for (const c of containers) {
      if (c.state.toLowerCase() === 'running' || keep.has(c.name.toLowerCase())) continue;
      if (isIgnored('post-update-watchdog', [`container:${c.name}`, c.name], now)) continue;
      const known = (stopped[c.name] = before[c.name] ?? { since: now.toISOString() });
      if (now.getTime() - Date.parse(known.since) < STOPPED_GRACE_MS) continue;
      past.push({ container: c.name, since: known.since, status: c.status });
      if (!known.remindedAt || now.getTime() - Date.parse(known.remindedAt) >= STOPPED_REMIND_MS) due = true;
    }
    // Anything running again (or removed) is forgotten, so it counts from zero next time.
    store.stopped = stopped;
    if (!due) return [];
    for (const r of past) stopped[r.container].remindedAt = now.toISOString();
    return past;
  });
}

/** "3 h" or "2 days". */
function duration(ms: number): string {
  const hours = Math.floor(ms / 3600_000);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}

/** Post the reminder when one is due. */
export async function remindStopped(containers: ContainerState[], now = new Date()): Promise<void> {
  const reminders = stoppedReminders(containers, now);
  if (reminders.length === 0) return;
  const lines = reminders.map(
    (r) => `• **${r.container}**: off for at least ${duration(now.getTime() - Date.parse(r.since))} (Docker says "${r.status}")`,
  );
  await postAlert('', {
    embeds: [
      {
        title: `⏹️ Not running (${reminders.length})`,
        description: lines.join('\n').slice(0, 2000),
        color: 0xe67e22,
        fields: [{ name: 'Suggestion', value: 'Start it in Unraid, or tell me to ignore it if it should stay off.' }],
        footer: { text: 'Post-update watchdog · daily until it runs again · report only' },
        timestamp: now.toISOString(),
      },
    ],
  });
}
