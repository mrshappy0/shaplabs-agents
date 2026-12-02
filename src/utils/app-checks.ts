/**
 * App-specific checks that use the app's own API to judge an update against
 * how it is actually set up here, instead of guessing from release notes.
 *
 * Jackett: every release removes indexers ("<sha> periodical: removed."). That
 * only matters if one of the removed indexers is configured here, so we ask
 * Jackett which indexers are configured and compare.
 *
 * Env (optional; unset = the check is skipped and noted):
 *   JACKETT_URL      e.g. http://192.168.1.195:9117
 *   JACKETT_API_KEY  Jackett's API key (top of its web UI)
 */

export interface AppCheckResult {
  /** Reasons that need the owner's approval (escalate to reviewFirst). */
  reasons: string[];
  /** Plain information shown with the update. */
  notes: string[];
}

const NONE: AppCheckResult = { reasons: [], notes: [] };

/** Indexer ids from Jackett's auto-generated release notes: "* <sha> <id>: removed". */
export function removedJackettIndexers(changelog: string): string[] {
  const out = new Set<string>();
  for (const m of changelog.matchAll(/^\s*[*-]\s+(?:[0-9a-f]{7,40}\s+)?([a-z0-9][\w.-]*):\s*removed\b/gim)) {
    out.add(m[1].toLowerCase());
  }
  return [...out];
}

async function configuredJackettIndexers(baseUrl: string, apiKey: string): Promise<string[]> {
  const url =
    `${baseUrl.replace(/\/$/, '')}/api/v2.0/indexers/all/results/torznab/api` +
    `?apikey=${encodeURIComponent(apiKey)}&t=indexers&configured=true`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Jackett API ${res.status}`);
  const xml = await res.text();
  return [...xml.matchAll(/<indexer\s+id="([^"]+)"/g)].map((m) => m[1].toLowerCase());
}

async function checkJackett(changelog: string): Promise<AppCheckResult> {
  const removed = removedJackettIndexers(changelog);
  if (removed.length === 0) return NONE;

  const url = process.env.JACKETT_URL;
  const key = process.env.JACKETT_API_KEY;
  if (!url || !key) {
    return {
      reasons: [
        `Removes indexers: ${removed.join(', ')}. Couldn't check which ones you use (JACKETT_URL / JACKETT_API_KEY not set).`,
      ],
      notes: [],
    };
  }

  let configured: string[];
  try {
    configured = await configuredJackettIndexers(url, key);
  } catch (err) {
    return {
      reasons: [
        `Removes indexers: ${removed.join(', ')}. Couldn't read your Jackett indexers (${err instanceof Error ? err.message : String(err)}).`,
      ],
      notes: [],
    };
  }

  const yours = removed.filter((id) => configured.includes(id));
  if (yours.length > 0) {
    return { reasons: [`Removes indexers you use: ${yours.join(', ')}. Find replacements before updating.`], notes: [] };
  }
  return { reasons: [], notes: [`Removed indexers (none of yours): ${removed.join(', ')}.`] };
}

/** Run the checks that apply to this image. Never throws. */
export async function runAppChecks(image: string, changelog: string | undefined): Promise<AppCheckResult> {
  if (!changelog) return NONE;
  try {
    if (/(^|\/)jackett$/i.test(image)) return await checkJackett(changelog);
  } catch {
    // An app check must never break the update check.
  }
  return NONE;
}

/** Container images that have an app check; the LLM is told not to repeat what the check covers. */
export function appCheckCovers(image: string): string | null {
  if (/(^|\/)jackett$/i.test(image)) return 'removed indexers (checked against the configured indexers in code)';
  return null;
}

// ── Busy checks: run right before a container is restarted ───────────────────
//
// Jellyfin: don't restart it while someone is watching. It's tried again at
// the next check (the update is still available then).
//
// Env (optional; unset = no check, update as before):
//   JELLYFIN_URL      e.g. http://192.168.1.195:8096
//   JELLYFIN_API_KEY  an API key from Dashboard → API Keys

async function jellyfinStreams(baseUrl: string, apiKey: string): Promise<number> {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/Sessions?activeWithinSeconds=600`, {
    headers: { Authorization: `MediaBrowser Token="${apiKey}"` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Jellyfin API ${res.status}`);
  const sessions = (await res.json()) as Array<{ NowPlayingItem?: unknown }>;
  return sessions.filter((s) => s.NowPlayingItem).length;
}

/**
 * Why this container shouldn't be restarted right now, or null to go ahead.
 * Never throws: if the app can't be asked, the update goes ahead as before.
 */
export async function busyReason(image: string): Promise<string | null> {
  if (/(^|\/)jellyfin$/i.test(image)) {
    const url = process.env.JELLYFIN_URL;
    const key = process.env.JELLYFIN_API_KEY;
    if (!url || !key) return null;
    try {
      const n = await jellyfinStreams(url, key);
      if (n > 0) {
        return `Someone is watching on Jellyfin (${n} stream${n === 1 ? '' : 's'}); not restarting it now. It is tried again at the next check.`;
      }
    } catch {
      return null;
    }
  }
  return null;
}
