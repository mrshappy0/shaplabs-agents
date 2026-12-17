/**
 * Deterministic update classification.
 *
 * Decides safe / reviewFirst / skip from facts we can compute: version
 * numbers, pre-release markers, image type, explicit breaking-change wording
 * in release notes, and the user's own review list. The LLM is only asked to
 * summarise changelogs and may escalate a "safe" update to "reviewFirst"; it
 * never decides on its own and never downgrades a rule's decision.
 */

export type Bucket = 'safe' | 'reviewFirst' | 'skip';

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  /** Further numeric parts, e.g. the build in 7.0.3.10918 → [10918]. */
  build: number[];
  /** Anything after the numeric part, e.g. "rc1" or "beta.2". Empty when none. */
  rest: string;
}

const PRERELEASE = /(^|[^a-z])(alpha|beta|rc|pre|preview|dev|nightly|canary|snapshot)([^a-z]|$)/i;

/**
 * Strip packaging noise so upstream and image versions compare:
 *   "v1.2.3" → "1.2.3"
 *   "10.10.7ubu2404-ls75" (linuxserver) → "10.10.7"
 *   "version-5.2.6.8376" (lscr tag style) → "5.2.6.8376"
 *   "release-4.0.1" (hotio tag style) → "4.0.1"
 */
export function normalizeVersion(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let v = raw.trim();
  v = v.replace(/^(version|release)[-_]/i, '');
  v = v.replace(/^v(?=\d)/i, '');
  v = v.replace(/-ls\d+$/i, ''); // linuxserver build suffix
  v = v.replace(/ubu\d{4}$/i, ''); // linuxserver ubuntu base marker
  v = v.replace(/[-+]r\d+$/i, ''); // alpine-style package revision
  return v || null;
}

export function parseVersion(raw: string | null | undefined): ParsedVersion | null {
  const v = normalizeVersion(raw);
  if (!v) return null;
  const m = v.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?((?:\.\d+)*)(.*)$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2] ?? 0),
    patch: Number(m[3] ?? 0),
    build: m[4] ? m[4].slice(1).split('.').map(Number) : [],
    rest: m[5].replace(/^[-.+]/, ''),
  };
}

export function isPrerelease(raw: string | null | undefined): boolean {
  const v = normalizeVersion(raw);
  return !!v && PRERELEASE.test(v);
}

/**
 * -1 / 0 / 1 on major.minor.patch and any further build numbers
 * (*arr apps ship 7.0.3.10912 → 7.0.3.10918); null when either side is not a version.
 */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  const na = [pa.major, pa.minor, pa.patch, ...pa.build];
  const nb = [pb.major, pb.minor, pb.patch, ...pb.build];
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const x = na[i] ?? 0;
    const y = nb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Images that hold data where an upgrade can need a dump/restore or migration. */
const STATEFUL_IMAGE = /(^|[/_-])(postgres|postgresql|pgvecto|mariadb|mysql|mongo|mongodb|redis|valkey|influxdb|elasticsearch|couchdb|clickhouse)([/:_-]|$)/i;

export function isStatefulImage(image: string): boolean {
  return STATEFUL_IMAGE.test(image);
}

/**
 * Release-note phrases that mean "a human should look before updating".
 * Deliberately narrower than "removed"/"deprecated", which appear in most
 * routine changelogs and made everything look risky.
 */
const BREAKING = [
  /breaking[\s-]*change/i,
  /\bBREAKING\b/,
  /migration (is )?required/i,
  /action required/i,
  /manual (intervention|steps?|migration)/i,
  /database migration/i,
  /back ?up (your|the) (database|db|data)/i,
  /⚠️/,
];

/**
 * Split a changelog built as "## <tag> (<date>)\n<body>" blocks and keep only
 * the releases newer than `currentVersion` (all of them when it is unknown).
 */
export function newerChangelogSections(changelog: string, currentVersion: string | null): string[] {
  const sections = changelog.split(/^## /m).filter((s) => s.trim());
  return sections
    .filter((s) => {
      const tag = s.split(/\s/, 1)[0];
      const cmp = compareVersions(tag, currentVersion);
      return cmp === null || cmp > 0;
    })
    .map((s) => `## ${s.trim()}`);
}

/** Appended to a changelog section header when GitHub marks the release as a pre-release. */
export const PRERELEASE_MARK = '[pre-release]';

/**
 * The part of a changelog ("## <tag> (<date>)[ [pre-release]]\n<body>" blocks)
 * that is actually being installed: releases newer than `current` and no newer
 * than `target`. Pre-releases are dropped unless the container follows a
 * pre-release channel. An unknown bound is open. Returns "" when nothing is left.
 */
export function changelogBetween(
  changelog: string,
  current: string | null,
  target: string | null,
  allowPrerelease = false,
): string {
  return changelog
    .split(/^## /m)
    .filter((s) => s.trim())
    .filter((s) => {
      const header = s.split('\n', 1)[0];
      const tag = header.split(/\s/, 1)[0];
      if (!allowPrerelease && (header.includes(PRERELEASE_MARK) || isPrerelease(tag))) return false;
      const afterCurrent = compareVersions(tag, current);
      const upToTarget = compareVersions(tag, target);
      return (afterCurrent === null || afterCurrent > 0) && (upToTarget === null || upToTarget <= 0);
    })
    .map((s) => `## ${s.trim()}`)
    .join('\n\n');
}

/** Explicit markers that count even inside a commit list. */
const BREAKING_EXPLICIT = [/breaking[\s-]*change/i, /\bBREAKING\b/, /⚠️/];

/**
 * A raw commit entry such as "* d6dcccd4 Fix newznab redirect database migration"
 * (Prowlarr, Jackett and others publish their release notes this way). Commit
 * subjects mention migrations routinely ("fix … migration"), so only explicit
 * breaking-change markers count there.
 */
const COMMIT_LINE = /^[*-]\s*[0-9a-f]{7,40}\b/i;

export function findBreakingLines(text: string, max = 3): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    const rules = COMMIT_LINE.test(t) ? BREAKING_EXPLICIT : BREAKING;
    const hit = t.slice(0, 200);
    // The same heading (e.g. "### Breaking Changes") recurs in every release section: say it once.
    if (t && rules.some((re) => re.test(t)) && !out.includes(hit)) out.push(hit);
    if (out.length >= max) break;
  }
  return out;
}

export interface ClassifyInput {
  containerName: string;
  image: string;
  tag: string;
  currentVersion: string | null;
  latestVersion: string | null;
  changelog?: string;
  /** Container names that always need approval (DOCKER_UPDATE_REVIEW_ALWAYS). */
  reviewAlways?: string[];
}

export interface Classification {
  bucket: Bucket;
  /** Why: shown as warnings for reviewFirst, as the reason for skip, as notes for safe. */
  reasons: string[];
}

export function reviewAlwaysFromEnv(value = process.env.DOCKER_UPDATE_REVIEW_ALWAYS): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function classifyUpdate(input: ClassifyInput): Classification {
  const { containerName, image, tag, currentVersion, latestVersion, changelog } = input;

  // A pre-release is only "skip" if the user didn't opt into a pre-release channel.
  if (latestVersion && isPrerelease(latestVersion) && !isPrerelease(tag)) {
    return { bucket: 'skip', reasons: [`Latest release ${latestVersion} is a pre-release.`] };
  }

  const reasons: string[] = [];

  if ((input.reviewAlways ?? []).includes(containerName.toLowerCase())) {
    reasons.push('Listed in DOCKER_UPDATE_REVIEW_ALWAYS, so it always needs approval.');
  }

  if (isStatefulImage(image)) {
    reasons.push('Database / data store image: back up its data before updating.');
  }

  const cur = parseVersion(currentVersion);
  const next = parseVersion(latestVersion);
  if (cur && next) {
    if (next.major > cur.major) {
      reasons.push(`Major version bump ${cur.major} → ${next.major}: check the upgrade notes for breaking changes.`);
    } else if (cur.major === 0 && next.major === 0 && next.minor > cur.minor) {
      reasons.push(`0.x minor bump ${cur.major}.${cur.minor} → ${next.major}.${next.minor}: pre-1.0 projects often break here.`);
    }
  }

  if (changelog) {
    const relevant = newerChangelogSections(changelog, currentVersion).join('\n');
    for (const line of findBreakingLines(relevant)) {
      reasons.push(`Release notes: "${line}"`);
    }
  }

  if (reasons.length > 0) return { bucket: 'reviewFirst', reasons };

  if (cur && next) {
    const cmp = compareVersions(currentVersion, latestVersion);
    if (cmp === 0) return { bucket: 'safe', reasons: ['Same version, rebuilt image.'] };
    return { bucket: 'safe', reasons: ['Minor or patch update with no breaking-change notes.'] };
  }
  return { bucket: 'safe', reasons: ['New image for this tag; no version information to compare.'] };
}

export function headline(counts: {
  total: number;
  safe: number;
  reviewFirst: number;
  skip: number;
  errors: number;
}): string {
  const bits: string[] = [];
  if (counts.safe) bits.push(`${counts.safe} safe update${counts.safe === 1 ? '' : 's'}`);
  if (counts.reviewFirst) bits.push(`${counts.reviewFirst} to review`);
  if (counts.skip) bits.push(`${counts.skip} skipped`);
  let text = `Checked ${counts.total - counts.errors}/${counts.total}: ${bits.length ? bits.join(', ') : 'everything is up to date'}.`;
  if (counts.errors) text += ` ${counts.errors} could not be checked.`;
  return text;
}

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_LABELS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];

/**
 * Days (0 = Sunday) on which rebuild-only updates (same app version, new image)
 * are applied. Images like hotio's are rebuilt almost daily; restarting for
 * that every day is churn. DOCKER_REBUILD_DAYS: "sun" (default), "sat,sun", "daily".
 */
export function rebuildDaysFromEnv(value = process.env.DOCKER_REBUILD_DAYS): number[] {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'daily') return [0, 1, 2, 3, 4, 5, 6];
  const days = v
    .split(',')
    .map((d) => DAY_NAMES.indexOf(d.trim().slice(0, 3)))
    .filter((i) => i >= 0);
  return days.length > 0 ? [...new Set(days)].sort() : [0];
}

export function describeDays(days: number[]): string {
  if (days.length === 7) return 'every day';
  return days.map((d) => DAY_LABELS[d]).join(', ');
}
