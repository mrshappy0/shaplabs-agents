import { TimeSignalProvider } from '@mastra/core/signals';

/** The owner's time zone when OWNER_TIME_ZONE is unset or not a valid IANA zone. */
export const DEFAULT_OWNER_TIME_ZONE = 'America/Denver';

/**
 * How often the time the model sees moves on. Fine enough for "mute this for
 * two hours", coarse enough that a busy chat adds at most four
 * `<current-time-update>` rows an hour.
 */
export const OWNER_TIME_INTERVAL_MIN = 15;

/** OWNER_TIME_ZONE if it names a real IANA zone, else the default (with a warning). */
export function ownerTimeZone(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.OWNER_TIME_ZONE?.trim();
  if (!raw) return DEFAULT_OWNER_TIME_ZONE;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    console.warn(`[owner-time] OWNER_TIME_ZONE "${raw}" is not a valid IANA time zone; using ${DEFAULT_OWNER_TIME_ZONE}.`);
    return DEFAULT_OWNER_TIME_ZONE;
  }
}

/**
 * Keeps an agent aware of the current time in the owner's zone through
 * Mastra's `<current-time>` state signal.
 *
 * Only for agents with Memory, called with a thread: Mastra throws for an
 * agent without memory and skips the signal for a call without a thread. The
 * stateless brains (changelog summariser, watchdog, monitors) don't qualify.
 */
export function ownerTimeSignal(env: NodeJS.ProcessEnv = process.env): TimeSignalProvider {
  return new TimeSignalProvider({
    timeZone: ownerTimeZone(env),
    interval: OWNER_TIME_INTERVAL_MIN * 60_000,
    // One owner, one zone: Discord messages carry no time zone to learn from.
    messageTimeZones: false,
  });
}
