/**
 * Containers updated outside the bot: by the Appdata Backup plugin (it updates
 * containers after its backup on the 1st and 15th), Unraid's Docker tab, a
 * manual pull. Those updates are normal and stay as they are; the bot just
 * notices them, says what updated them when it can tell, and hands them to the
 * post-update watchdog like its own updates.
 *
 * The watchdog's 30-min heartbeat (no LLM) lists the containers once and
 * compares each image with the last one seen (agent-state.json → images).
 * The first run only records what is there. A container the bot is updating
 * right now is left alone; when the bot's update ends, it records the result,
 * so its own updates never look like outside ones. The bot's own container is
 * left out: every deploy recreates it.
 *
 * Who did it: Appdata Backup writes "'<name>' updated." to its run log
 * (/tmp/appdata.backup/ab.log on Tower, mounted read only). Anything else is
 * reported as "not by the bot".
 */
import { readFileSync, statSync } from 'node:fs';
import { updateStore, type KnownImage } from './state';

/** How long a container the bot started updating is treated as the bot's, at most. */
export const BOT_UPDATE_HOLD_MS = 30 * 60_000;

/** After the bot lost track of its update (it may still land), how long a new image still counts as the bot's. */
export const BOT_UPDATE_LOST_HOLD_MS = 2 * 60 * 60_000;

/** An Appdata Backup log older than this is from an earlier run, not the update just seen. */
export const BACKUP_LOG_MAX_AGE_MS = 24 * 60 * 60_000;

export interface SeenContainer {
  name: string;
  imageId: string;
  state: string;
}

export interface OutsideUpdate {
  container: string;
  previousImageId: string;
  newImageId: string;
  /** Running when last seen before the update. */
  wasRunning: boolean;
}

const isRunning = (state: string) => state.toLowerCase() === 'running';

/** The bot starts updating a container: leave it alone until the update ends (or the hold runs out). */
export function noteBotUpdateStarted(container: string, now = new Date()): void {
  updateStore((store) => {
    const images = (store.images ??= {});
    const known = images[container];
    if (known) known.botUntil = new Date(now.getTime() + BOT_UPDATE_HOLD_MS).toISOString();
  });
}

/**
 * The bot's update ended: the container now runs `imageId` (the old one if it
 * didn't change). `undefined` = the bot lost track and the image may still
 * change: whatever the container runs during the next couple of hours counts
 * as the bot's.
 */
export function noteBotUpdateEnded(container: string, imageId: string | undefined, now = new Date()): void {
  updateStore((store) => {
    const images = (store.images ??= {});
    const known = images[container];
    if (!known) return;
    if (imageId) {
      known.imageId = imageId;
      delete known.botUntil;
    } else {
      known.botUntil = new Date(now.getTime() + BOT_UPDATE_LOST_HOLD_MS).toISOString();
    }
  });
}

/**
 * Compare the containers seen now with the images last seen, record the new
 * state, and return the containers whose image changed without the bot.
 */
export function detectOutsideUpdates(containers: SeenContainer[], now = new Date()): OutsideUpdate[] {
  return updateStore((store) => {
    const first = store.images === undefined;
    const images: Record<string, KnownImage> = (store.images ??= {});
    const changed: OutsideUpdate[] = [];
    const present = new Set<string>();
    for (const c of containers) {
      if (!c.imageId) continue;
      present.add(c.name);
      const known = images[c.name];
      if (known?.botUntil && Date.parse(known.botUntil) > now.getTime()) {
        // The bot is updating it: whatever it runs now is the bot's doing.
        images[c.name] = { imageId: c.imageId, running: known.running, botUntil: known.botUntil };
        continue;
      }
      if (known && !first && known.imageId !== c.imageId) {
        changed.push({ container: c.name, previousImageId: known.imageId, newImageId: c.imageId, wasRunning: known.running });
      }
      images[c.name] = { imageId: c.imageId, running: isRunning(c.state) };
    }
    // A removed container is forgotten; if it comes back, it is new, not updated.
    for (const name of Object.keys(images)) if (!present.has(name)) delete images[name];
    return changed;
  });
}

export function backupLogPath(): string {
  return process.env.APPDATA_BACKUP_LOG_PATH ?? '/host/appdata-backup/ab.log';
}

/**
 * "Appdata Backup at 04:09 (15.12.2026)" when the plugin's current run log
 * says it updated this container, else null. Times are Tower's local time, as
 * the plugin writes them.
 */
export function backupUpdateSource(container: string, now = new Date(), path = backupLogPath()): string | null {
  let log: string;
  try {
    if (now.getTime() - statSync(path).mtimeMs > BACKUP_LOG_MAX_AGE_MS) return null;
    log = readFileSync(path, 'utf8');
  } catch {
    return null; // not mounted, or no run since Tower started
  }
  const escaped = container.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = new RegExp(`^\\[(\\d{2}\\.\\d{2}\\.\\d{4}) (\\d{2}:\\d{2}):\\d{2}\\].*'${escaped}' updated\\.`, 'm').exec(log);
  return line ? `Appdata Backup at ${line[2]} (${line[1]})` : null;
}

/** Who updated it, in words for the owner. */
export function updateSource(container: string, now = new Date()): string {
  return backupUpdateSource(container, now) ?? 'not the bot (Unraid’s Docker tab, a manual pull or another tool)';
}
