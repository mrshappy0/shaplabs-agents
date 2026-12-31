/**
 * Backup verifier: are the appdata backups still happening?
 *
 * The Appdata Backup plugin writes one dated folder per run
 * (ab_YYYYMMDD_HHMMSS). On Tower these sit at the top of the pool, so the
 * Unraid API lists them as shares, and we can read their dates with the
 * API key the app already has: no new mount, no new access.
 *
 * Env (optional):
 *   BACKUP_SHARE_PATTERN  regex with groups (YYYYMMDD)(HHMMSS); default ^ab_(\d{8})_(\d{6})$
 *   BACKUP_MAX_AGE_DAYS   alert when the newest backup is older; default 18
 *                         (backups run on the 1st and 15th, so the 15th to the
 *                         1st is 17 days after a 31-day month, plus the run)
 *
 * Rules only: no LLM.
 */
import type { Finding, MonitorDef, SenseResult } from '../monitor';
import { unraidQuery } from '../http';

const DEFAULT_PATTERN = '^ab_(\\d{8})_(\\d{6})$';

export function backupFindings(shareNames: string[], now: Date): SenseResult {
  const pattern = new RegExp(process.env.BACKUP_SHARE_PATTERN || DEFAULT_PATTERN);
  const maxAgeDays = Number(process.env.BACKUP_MAX_AGE_DAYS) > 0 ? Number(process.env.BACKUP_MAX_AGE_DAYS) : 18;

  const backups = shareNames
    .map((name) => {
      const m = pattern.exec(name);
      if (!m) return null;
      const [d, t = '000000'] = [m[1], m[2]];
      const at = Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}Z`);
      return Number.isFinite(at) ? { name, at } : null;
    })
    .filter((b): b is { name: string; at: number } => b !== null)
    .sort((a, b) => b.at - a.at);

  const findings: Finding[] = [];
  if (backups.length === 0) {
    findings.push({
      id: 'backup:none',
      severity: 'alert',
      title: 'No appdata backups found',
      detail: `Nothing matches ${pattern.source} on Tower.`,
    });
    return { findings };
  }
  const newest = backups[0];
  const ageDays = (now.getTime() - newest.at) / 86_400_000;
  if (ageDays > maxAgeDays) {
    findings.push({
      id: `backup:stale:${newest.name}`,
      severity: 'alert',
      title: `Last appdata backup is ${Math.floor(ageDays)} days old`,
      detail: `Newest is ${newest.name}; expected one at least every ${maxAgeDays} days. Check the Appdata Backup plugin's log.`,
    });
  }
  return { findings, context: [`${backups.length} backups; newest ${newest.name}.`] };
}

export const backupVerifier: MonitorDef = {
  agent: 'backup-verifier',
  missingConfig: () => (process.env.UNRAID_API_URL && process.env.UNRAID_API_KEY ? null : 'UNRAID_API_URL / UNRAID_API_KEY'),
  async sense({ now }) {
    const r = await unraidQuery<{ shares: Array<{ name: string | null }> }>('query { shares { name } }');
    return backupFindings(r.shares.map((s) => s.name ?? '').filter(Boolean), now);
  },
  // Re-alert a stale backup every day until it's fixed.
  realertHours: 24,
};
