import { createTool } from '@mastra/core/tools';
import { updateLog } from '../../utils/update-log';
import { deleteRegistryCache, loadRegistryCache, saveRegistryCache } from '../../utils/registry-cache';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Exported constants
// ---------------------------------------------------------------------------

/** Image tags that represent floating/rolling releases without a fixed version. */
export const FLOATING_TAGS = new Set([
  'latest', 'nightly', 'stable', 'edge', 'dev', 'main', 'master',
]);

// ---------------------------------------------------------------------------
// Exported types
// ---------------------------------------------------------------------------

export type ListDockerContainersOutput = {
  containers: Array<{
    dockerId: string;
    name: string;
    image: string;
    tag: string;
    imageId: string;
    digestPin: string | null;
    runningVersion: string | null;
    state: string;
    status: string;
    autoStart?: boolean;
    sourceUrl: string | null;
    templatePath: string | null;
  }>;
  totalCount: number;
  error?: string;
};

export type CheckRegistryUpdatesOutput = {
  results: Array<{
    image: string;
    tag: string;
    updateAvailable: boolean;
    localDigest: string;
    remoteDigest?: string;
    error?: string;
  }>;
};

export type ResolveVersionOutput = {
  resolvedVersion: string | null;
  checkedTags: number;
  error?: string;
};

// ---------------------------------------------------------------------------
// Tool: List Docker Containers (live from Unraid API)
// ---------------------------------------------------------------------------

/**
 * The app version an image declares in its labels, or null.
 * Used for both the running container and the new image in the registry.
 */
export function versionFromLabels(labels: Record<string, string> | null | undefined): string | null {
  const l = labels ?? {};
  const candidates = [
    l['org.opencontainers.image.version'],
    // linuxserver images use build_version: "Linuxserver.io version:- X.Y.Z-lsNNN ..."
    l['build_version']?.match(/version:-\s*([^\s]+)/)?.[1],
  ];
  for (const raw of candidates) {
    if (raw && looksLikeAppVersion(raw)) return raw;
  }
  return null;
}

/**
 * True for real app versions ("4.0.20.3014", "v1.2", "release-2.3.0", "10.10.7-ls75").
 * False for tags and hashes that images put in version labels ("latest-amd64",
 * "8d8ce4ad-ls35", "develop") and for Ubuntu/Debian release names ("24.04").
 */
export function looksLikeAppVersion(raw: string): boolean {
  const v = raw.trim().replace(/^(version|release)[-_]/i, '').replace(/^v(?=\d)/i, '');
  if (/^\d{2}\.\d{2}$/.test(v)) return false;
  return /^\d+\.\d+/.test(v);
}

/** Compose project of the bot itself (docker-compose.yml, scripts/tower-deploy.sh). */
export const BOT_COMPOSE_PROJECT = 'mastra-app';

/**
 * Why Unraid can't update this container, or null when it can. Unraid updates
 * a container by recreating it from its dockerMan template, so it can't update
 * one without a template, nor one a compose stack created (even when an old
 * template with the same name is still lying around: Unraid "finishes" and
 * nothing changes).
 */
export function notUpdatableByUnraid(c: {
  templatePath: string | null;
  composeProject?: string | null;
  composeFile?: string | null;
}): string | null {
  if (c.composeProject === BOT_COMPOSE_PROJECT) {
    return (
      'The bot\'s own stack, deployed by CI/CD: merge to main, or run the Build & Deploy workflow to redeploy. ' +
      "Don't use Compose Manager's Update Stack on it."
    );
  }
  if (c.composeProject) {
    return (
      `Part of the "${c.composeProject}" compose stack${c.composeFile ? ` (${c.composeFile})` : ''}, so Unraid ` +
      "can't update it; update it with docker compose there."
    );
  }
  if (c.templatePath === null) {
    return 'No Unraid template (managed elsewhere, e.g. a compose stack); update it where it is defined.';
  }
  return null;
}

export const listDockerContainers = createTool({
  id: 'list-docker-containers',
  description:
    'Queries the Unraid GraphQL API to get the LIVE list of Docker containers ' +
    'running on the server, including their state, image, running version, and status. ' +
    'The runningVersion field is extracted from container labels (org.opencontainers.image.version ' +
    'or build_version). Use this to compare against GitHub releases. ' +
    'Requires UNRAID_API_URL and UNRAID_API_KEY env vars.',
  inputSchema: z.object({
    stateFilter: z
      .enum(['running', 'exited', 'all'])
      .nullable()
      .describe('Filter by container state. Defaults to "all". Pass null to use the default.'),
  }),
  outputSchema: z.object({
    containers: z.array(
      z.object({
        dockerId: z.string().describe('Actual Docker container ID (short hash) — use this as the mutation identifier, not imageId.'),
        name: z.string(),
        image: z.string(),
        tag: z.string(),
        imageId: z.string(),
        digestPin: z.string().nullable().describe('If the image is digest-pinned (e.g. @sha256:...), this is the pinned digest. null otherwise.'),
        runningVersion: z.string().nullable(),
        state: z.string(),
        status: z.string(),
        autoStart: z.boolean().optional(),
        sourceUrl: z.string().nullable().describe('GitHub URL from org.opencontainers.image.source label — often points to the Docker packaging repo, not the upstream app'),
        templatePath: z.string().nullable().describe(
          'Path of the Unraid (dockerMan) template this container was created from. ' +
          'null means the container has no template (e.g. it belongs to a compose stack) and ' +
          'Unraid cannot update it.',
        ),
        composeProject: z
          .string()
          .nullable()
          .optional()
          .describe('Docker Compose project the container belongs to (com.docker.compose.project label), or null.'),
        composeFile: z.string().nullable().optional().describe('Its compose file, from the compose labels.'),
      }),
    ),
    totalCount: z.number(),
    error: z.string().optional(),
  }),
  execute: async ({ stateFilter }) => {
    const apiUrl = process.env.UNRAID_API_URL;
    const apiKey = process.env.UNRAID_API_KEY;

    if (!apiUrl || !apiKey) {
      return {
        containers: [],
        totalCount: 0,
        error:
          'Missing UNRAID_API_URL or UNRAID_API_KEY environment variables. ' +
          'Set them in .env — URL is your Unraid server GraphQL endpoint ' +
          '(e.g. http://unraid.local/graphql) and API key is from ' +
          'Settings → Management Access → API Keys.',
      };
    }

    const query = `
      query {
        docker {
          containers {
            id
            names
            image
            imageId
            state
            status
            autoStart
            labels
            templatePath
          }
        }
      }
    `;

    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({ query }),
      });

      if (!response.ok) {
        return {
          containers: [],
          totalCount: 0,
          error: `Unraid API ${response.status}: ${response.statusText}`,
        };
      }

      const json = (await response.json()) as {
        data?: {
          docker?: {
            containers?: Array<{
              id: string;
              names: string[];
              image: string;
              imageId: string;
              state: string;
              status: string;
              autoStart: boolean;
              labels: Record<string, string> | null;
              templatePath?: string | null;
            }>;
          };
        };
        errors?: Array<{ message: string }>;
      };

      if (json.errors?.length) {
        return {
          containers: [],
          totalCount: 0,
          error: `GraphQL errors: ${json.errors.map((e) => e.message).join('; ')}`,
        };
      }

      const raw = json.data?.docker?.containers ?? [];

      const containers = raw
        .filter((c) => {
          if (!stateFilter || stateFilter === 'all') return true;
          return c.state.toLowerCase() === stateFilter;
        })
        .map((c) => {
          const imageWithTag = c.image;

          // Handle digest-pinned images: image:tag@sha256:... or image@sha256:...
          let imageName: string;
          let tag: string;
          let digestPin: string | null = null;

          const atIdx = imageWithTag.indexOf('@sha256:');
          const baseRef = atIdx !== -1 ? imageWithTag.slice(0, atIdx) : imageWithTag;
          if (atIdx !== -1) {
            digestPin = imageWithTag.slice(atIdx + 1); // 'sha256:abc...'
          }

          if (baseRef.includes(':')) {
            imageName = baseRef.slice(0, baseRef.lastIndexOf(':'));
            tag = baseRef.slice(baseRef.lastIndexOf(':') + 1);
          } else {
            imageName = baseRef;
            tag = 'latest';
          }

          // Extract running version from OCI labels
          const labels = c.labels ?? {};
          const runningVersion = versionFromLabels(labels);

          // Extract source URL from OCI labels (may point to Docker packaging repo)
          const sourceUrl = labels['org.opencontainers.image.source'] || null;

          return {
            dockerId: c.id,
            // Container names from Docker often start with "/", strip it
            name: (c.names?.[0] ?? c.id).replace(/^\//, ''),
            image: imageName,
            tag,
            digestPin,
            imageId: c.imageId,
            runningVersion,
            state: c.state,
            status: c.status,
            autoStart: c.autoStart,
            sourceUrl,
            templatePath: c.templatePath ?? null,
            composeProject: labels['com.docker.compose.project'] || null,
            composeFile: labels['com.docker.compose.project.config_files'] || null,
          };
        });

      return {
        containers,
        totalCount: containers.length,
      };
    } catch (error) {
      return {
        containers: [],
        totalCount: 0,
        error: `Failed to query Unraid API: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
});

// ---------------------------------------------------------------------------
// Tool: Check GitHub Releases
// ---------------------------------------------------------------------------

export const checkGithubReleases = createTool({
  id: 'check-github-releases',
  description:
    'Fetches the latest GitHub releases for a repository. Use this to see ' +
    'what versions are available, read changelogs, and determine if an ' +
    'update is safe. Supports an optional GITHUB_TOKEN env var for higher ' +
    'rate limits (unauthenticated: 60 req/hr, authenticated: 5000 req/hr).',
  inputSchema: z.object({
    owner: z.string().describe('GitHub repository owner/organization (e.g. "jellyfin")'),
    repo: z.string().describe('GitHub repository name (e.g. "jellyfin")'),
    count: z
      .number()
      .nullable()
      .describe('Number of recent releases to fetch (default: 2, max: 10). Pass null to use the default.'),
  }),
  outputSchema: z.object({
    repository: z.string(),
    releases: z.array(
      z.object({
        tagName: z.string(),
        name: z.string(),
        publishedAt: z.string(),
        isPreRelease: z.boolean(),
        isDraft: z.boolean(),
        body: z.string(),
        url: z.string(),
      }),
    ),
    rateLimitRemaining: z.number().optional(),
    error: z.string().optional(),
  }),
  execute: async ({ owner, repo, count }) => {
    const perPage = Math.min(count ?? 2, 10);
    const url = `https://api.github.com/repos/${owner}/${repo}/releases?per_page=${perPage}`;

    try {
      const headers = githubHeaders();
      const response = await fetch(url, { headers });

      const rateLimitRemaining = Number(response.headers.get('x-ratelimit-remaining') ?? -1);

      if (!response.ok) {
        return {
          repository: `${owner}/${repo}`,
          releases: [],
          rateLimitRemaining: rateLimitRemaining >= 0 ? rateLimitRemaining : undefined,
          error: `GitHub API ${response.status}: ${response.statusText}`,
        };
      }

      const data = (await response.json()) as Array<{
        tag_name: string;
        name: string | null;
        published_at: string;
        prerelease: boolean;
        draft: boolean;
        body: string | null;
        html_url: string;
      }>;

      return {
        repository: `${owner}/${repo}`,
        releases: data.map((release) => ({
          tagName: release.tag_name,
          name: release.name || release.tag_name,
          publishedAt: release.published_at,
          isPreRelease: release.prerelease,
          isDraft: release.draft,
          // Truncate huge changelogs to keep token usage manageable
          body: (release.body || 'No release notes provided.').slice(0, 2000),
          url: release.html_url,
        })),
        rateLimitRemaining: rateLimitRemaining >= 0 ? rateLimitRemaining : undefined,
      };
    } catch (error) {
      return {
        repository: `${owner}/${repo}`,
        releases: [],
        error: `Failed to fetch: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
});

// ---------------------------------------------------------------------------
// Registry helpers
// ---------------------------------------------------------------------------

export interface RegistryInfo {
  registryUrl: string;
  tokenUrl: string;
  repo: string;
}

/**
 * Parse a Docker image name into registry URL, auth token URL, and repo path.
 */
export function parseRegistry(image: string): RegistryInfo {
  // GHCR
  if (image.startsWith('ghcr.io/')) {
    const repo = image.replace('ghcr.io/', '');
    return {
      registryUrl: 'https://ghcr.io',
      tokenUrl: `https://ghcr.io/token?service=ghcr.io&scope=repository:${repo}:pull`,
      repo,
    };
  }

  // LSCR (Linux Server Container Registry) — proxies to GHCR
  if (image.startsWith('lscr.io/')) {
    const repo = image.replace('lscr.io/', '');
    return {
      registryUrl: 'https://ghcr.io',
      tokenUrl: `https://ghcr.io/token?service=ghcr.io&scope=repository:${repo}:pull`,
      repo,
    };
  }

  // Docker Hub — strip common prefixes (docker.io/, index.docker.io/)
  let stripped = image;
  for (const prefix of ['docker.io/', 'index.docker.io/']) {
    if (stripped.startsWith(prefix)) {
      stripped = stripped.slice(prefix.length);
      break;
    }
  }
  // Official images use library/ prefix (e.g. "redis" → "library/redis")
  const repo = stripped.includes('/') ? stripped : `library/${stripped}`;
  return {
    registryUrl: 'https://registry-1.docker.io',
    tokenUrl: `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`,
    repo,
  };
}

/**
 * Get an auth token for pulling manifests.
 * Uses Docker Hub credentials (DOCKERHUB_USERNAME + DOCKERHUB_TOKEN) when
 * available to avoid anonymous rate-limits / 401s. Falls back to anonymous.
 */
async function getRegistryToken(tokenUrl: string): Promise<string> {
  const headers: Record<string, string> = {};

  // Docker Hub auth endpoint accepts Basic auth to issue an authenticated token
  const dhUser = process.env.DOCKERHUB_USERNAME;
  const dhToken = process.env.DOCKERHUB_TOKEN;
  if (dhUser && dhToken && tokenUrl.includes('auth.docker.io')) {
    const creds = Buffer.from(`${dhUser}:${dhToken}`).toString('base64');
    headers['Authorization'] = `Basic ${creds}`;
  }

  countRequest(tokenUrl);
  const res = await fetch(tokenUrl, { headers });
  if (res.status === 429) noteRateLimit(new URL(tokenUrl).origin, res);
  if (!res.ok) throw new Error(`Token request failed: ${res.status} ${res.statusText}`);
  const data = (await res.json()) as { token: string };
  return data.token;
}

// ── Registry economy ─────────────────────────────────────────────────────────
//
// Docker Hub counts every GET on /v2/<repo>/manifests/<ref> against the pull
// rate limit (anonymous: 100/hour per public IP, shared with Unraid's own
// image pulls). HEAD requests are free. So:
//   1. HEAD the tag to learn its manifest digest (free).
//   2. Manifests are content-addressed, so the config digest behind a manifest
//      digest never changes: cache it. An unchanged tag then costs 0 pulls.
//   3. Only GET when the tag points somewhere new.
//   4. After a 429, stop calling Docker Hub until the limit window passes,
//      so the bot doesn't use up the quota Unraid needs to pull updates.
//   5. Save the caches to a file (utils/registry-cache.ts), so a restart
//      doesn't make the next check fetch every manifest again.

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const CONFIG_CACHE_MAX = 2000;
/** `${registryUrl}/${repo}@${manifestDigest}` → image config digest. */
const configDigestCache = new Map<string, string>();
/** `${registryUrl}/${repo}@${configDigest}` → the app version in that image's labels (null = none). */
const imageVersionCache = new Map<string, string | null>();

/** Whether the caches were read from the file yet, and whether they changed since the last save. */
let registryCacheLoaded = false;
let registryCacheDirty = false;

function ensureRegistryCacheLoaded(): void {
  if (registryCacheLoaded) return;
  registryCacheLoaded = true;
  const saved = loadRegistryCache();
  for (const [k, v] of Object.entries(saved.configDigests)) configDigestCache.set(k, v);
  for (const [k, v] of Object.entries(saved.versions)) imageVersionCache.set(k, v);
}

/** Map insertion order is age order: drop the oldest entry once the map is full. */
function boundedSet<V>(map: Map<string, V>, key: string, value: V): void {
  if (!map.has(key) && map.size >= CONFIG_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
  registryCacheDirty = true;
}

function cacheConfig(key: string, configDigest: string): void {
  boundedSet(configDigestCache, key, configDigest);
}

/** Save the caches when a check added to them. A failed save only costs requests next time. */
function persistRegistryCache(): void {
  if (!registryCacheDirty) return;
  try {
    saveRegistryCache({
      configDigests: Object.fromEntries(configDigestCache),
      versions: Object.fromEntries(imageVersionCache),
    });
    registryCacheDirty = false;
  } catch (err) {
    updateLog('registry.cache-save-failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Epoch ms until which Docker Hub calls are skipped after a 429. */
let dockerHubBlockedUntil = 0;

export class RegistryRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryRateLimitError';
  }
}

const isDockerHub = (registryUrl: string) => registryUrl.includes('docker.io');

function registryName(registryUrl: string): string {
  if (isDockerHub(registryUrl)) return 'Docker Hub';
  if (registryUrl.includes('ghcr.io')) return "GitHub's registry (ghcr.io)";
  return registryUrl.replace(/^https?:\/\//, '');
}

// Requests per registry host during the current check, logged with every
// check so rate-limit problems can be traced to bursts (or ruled out).
const registryRequests = new Map<string, { requests: number; rateLimited: number }>();

function countRequest(url: string, rateLimited = false): void {
  const host = new URL(url).host;
  const s = registryRequests.get(host) ?? { requests: 0, rateLimited: 0 };
  if (rateLimited) s.rateLimited++;
  else s.requests++;
  registryRequests.set(host, s);
}

/** Registry request counts since the last call, e.g. { "ghcr.io": "62 requests, 3 rate-limited" }. */
export function takeRegistryStats(): Record<string, string> {
  const out = Object.fromEntries(
    [...registryRequests].map(([host, s]) => [host, `${s.requests} requests${s.rateLimited ? `, ${s.rateLimited} rate-limited` : ''}`]),
  );
  registryRequests.clear();
  return out;
}

function noteRateLimit(registryUrl: string, res: Response): never {
  const retryAfter = Number(res.headers.get('retry-after'));
  countRequest(res.url || registryUrl, true);
  updateLog('registry.rate-limited', {
    registry: new URL(registryUrl).host,
    status: res.status,
    retryAfterS: Number.isFinite(retryAfter) ? retryAfter : undefined,
    limit: res.headers.get('ratelimit-limit') ?? res.headers.get('x-ratelimit-limit') ?? undefined,
    remaining: res.headers.get('ratelimit-remaining') ?? res.headers.get('x-ratelimit-remaining') ?? undefined,
    requestsThisCheck: registryRequests.get(new URL(registryUrl).host)?.requests,
  });
  if (isDockerHub(registryUrl)) {
    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 60 * 60 * 1000;
    dockerHubBlockedUntil = Date.now() + waitMs;
  }
  throw new RegistryRateLimitError(
    isDockerHub(registryUrl)
      ? `${registryName(registryUrl)} rate limit reached (HTTP 429); skipped so the quota is left for Unraid. ` +
          'Setting DOCKERHUB_USERNAME/DOCKERHUB_TOKEN raises the limit.'
      : `${registryName(registryUrl)} rate limit reached (HTTP 429), still limited after retrying; checked again tomorrow.`,
  );
}

/**
 * Read the app version the new image declares, from its config blob.
 * Blob downloads don't count as Docker Hub pulls (only manifest GETs do).
 * Best effort: any failure returns null and the caller falls back to GitHub.
 */
async function getRemoteImageVersion(
  registryUrl: string,
  repo: string,
  configDigest: string,
  token: string,
): Promise<string | null> {
  const key = `${registryUrl}/${repo}@${configDigest}`;
  if (imageVersionCache.has(key)) return imageVersionCache.get(key)!;
  try {
    countRequest(registryUrl);
    const res = await fetch(`${registryUrl}/v2/${repo}/blobs/${configDigest}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { config?: { Labels?: Record<string, string> | null } };
    const version = versionFromLabels(body.config?.Labels);
    boundedSet(imageVersionCache, key, version);
    return version;
  } catch {
    return null;
  }
}

// ── ghcr.io pacing ────────────────────────────────────────────────────────────
//
// ghcr answers bursts with 429 and "retry-after: 0", i.e. a burst limit, not a
// quota. In prod it starts at about 55 requests within 10 s and still refuses
// 20 s later, so the window is closer to a minute. ghcr checks therefore run a
// few at a time, and a ghcr 429 is retried after pauses long enough to outlast
// that window instead of leaving the container unchecked (the daily check has
// time to wait). Docker Hub keeps its own rule (stop after a 429), because
// there a 429 means the hourly pull quota is used up.

export const GHCR_PACING = { concurrency: 3, retryDelaysMs: [30_000, 60_000, 90_000] };

let ghcrActive = 0;
const ghcrWaiting: Array<() => void> = [];

async function withGhcrSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (ghcrActive >= GHCR_PACING.concurrency) await new Promise<void>((r) => ghcrWaiting.push(r));
  ghcrActive++;
  try {
    return await fn();
  } finally {
    ghcrActive--;
    ghcrWaiting.shift()?.();
  }
}

/** Run one ghcr check with pacing, retrying after a 429 burst limit. Other registries run as is. */
async function paced<T>(registryUrl: string, label: string, fn: () => Promise<T>): Promise<T> {
  if (!registryUrl.includes('ghcr.io')) return fn();
  return withGhcrSlot(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const delay = GHCR_PACING.retryDelaysMs[attempt];
        if (!(err instanceof RegistryRateLimitError) || delay === undefined) throw err;
        updateLog('registry.retry', { registry: 'ghcr.io', image: label, attempt: attempt + 1, waitS: delay / 1000 });
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  });
}

/** Test hook: forget cached digests (in memory and on disk) and any Docker Hub cool-down. */
export function resetRegistryState(): void {
  configDigestCache.clear();
  imageVersionCache.clear();
  deleteRegistryCache();
  registryCacheLoaded = false;
  registryCacheDirty = false;
  dockerHubBlockedUntil = 0;
}

/** Test hook: drop the in-memory caches as a restart would, keeping the saved file. */
export function simulateRestartForTests(): void {
  configDigestCache.clear();
  imageVersionCache.clear();
  registryCacheLoaded = false;
  registryCacheDirty = false;
}

/** HEAD a manifest reference; returns its digest, or null when the registry doesn't say. */
async function headManifestDigest(registryUrl: string, repo: string, ref: string, token: string): Promise<string | null> {
  try {
    countRequest(registryUrl);
    const res = await fetch(`${registryUrl}/v2/${repo}/manifests/${ref}`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
    });
    if (res.status === 429) noteRateLimit(registryUrl, res);
    if (!res.ok) return null;
    return res.headers.get('docker-content-digest');
  } catch (err) {
    if (err instanceof RegistryRateLimitError) throw err;
    return null; // HEAD is only an optimisation; fall back to GET
  }
}

async function getManifest(registryUrl: string, repo: string, ref: string, token: string, accept: string) {
  countRequest(registryUrl);
  const res = await fetch(`${registryUrl}/v2/${repo}/manifests/${ref}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: accept },
  });
  if (res.status === 429) noteRateLimit(registryUrl, res);
  if (!res.ok) throw new Error(`Manifest fetch failed: ${res.status} ${res.statusText}`);
  return {
    digest: res.headers.get('docker-content-digest'),
    body: (await res.json()) as {
      config?: { digest: string };
      manifests?: Array<{ digest: string; platform?: { architecture: string; os: string }; mediaType: string }>;
    },
  };
}

/**
 * Fetch the image config digest (what Docker reports as the local imageId) for
 * a tag. Handles single-arch manifests and multi-arch indexes (linux/amd64).
 */
async function getRemoteConfigDigest(
  registryUrl: string,
  repo: string,
  tag: string,
  token: string,
): Promise<string> {
  if (isDockerHub(registryUrl) && Date.now() < dockerHubBlockedUntil) {
    const mins = Math.ceil((dockerHubBlockedUntil - Date.now()) / 60_000);
    throw new RegistryRateLimitError(
      `Docker Hub pull rate limit reached earlier; skipping Docker Hub checks for about ${mins} more min.`,
    );
  }

  ensureRegistryCacheLoaded();
  const key = (digest: string) => `${registryUrl}/${repo}@${digest}`;

  // 1. Free: which manifest does the tag point to right now?
  const tagDigest = await headManifestDigest(registryUrl, repo, tag, token);
  if (tagDigest && configDigestCache.has(key(tagDigest))) return configDigestCache.get(key(tagDigest))!;

  // 2. Changed (or unknown): read it.
  const top = await getManifest(registryUrl, repo, tag, token, MANIFEST_ACCEPT);
  const topDigest = tagDigest ?? top.digest;

  if (top.body.config?.digest) {
    if (topDigest) cacheConfig(key(topDigest), top.body.config.digest);
    return top.body.config.digest;
  }

  if (top.body.manifests?.length) {
    const amd64 = top.body.manifests.find((m) => m.platform?.architecture === 'amd64' && m.platform?.os === 'linux');
    const target = amd64 ?? top.body.manifests[0];

    let config = configDigestCache.get(key(target.digest));
    if (!config) {
      const plat = await getManifest(
        registryUrl,
        repo,
        target.digest,
        token,
        'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json',
      );
      config = plat.body.config?.digest;
      if (!config) throw new Error('Could not extract config digest from platform manifest');
      cacheConfig(key(target.digest), config);
    }
    if (topDigest) cacheConfig(key(topDigest), config);
    return config;
  }

  throw new Error('Could not extract config digest from manifest');
}

// ---------------------------------------------------------------------------
// Tool: Check Registry Updates
// ---------------------------------------------------------------------------

export const checkRegistryUpdates = createTool({
  id: 'check-registry-updates',
  description:
    'Checks Docker registries (Docker Hub, GHCR, LSCR) to determine if newer ' +
    'images are available for the given containers. Compares the remote image ' +
    'config digest against the local imageId. If they match, the container is ' +
    'truly up to date — regardless of what GitHub releases say. ' +
    'Accepts up to 20 containers per call. You MUST call this for every container — never skip any.',
  inputSchema: z.object({
    containers: z.array(
      z.object({
        image: z.string().describe('Full image name without tag (e.g. "ghcr.io/hotio/radarr")'),
        tag: z.string().describe('Image tag (e.g. "latest")'),
        localImageId: z.string().describe('Local imageId from Unraid (sha256:...)'),
      }).describe('Containers to check. Max 20 per call - send as many as possible per batch.')),
  }),
  outputSchema: z.object({
    results: z.array(
      z.object({
        image: z.string(),
        tag: z.string(),
        updateAvailable: z.boolean(),
        localDigest: z.string(),
        remoteDigest: z.string().optional(),
        remoteVersion: z.string().nullable().optional().describe("App version declared by the new image's labels, when it has one"),
        error: z.string().optional(),
      }),
    ),
  }),
  execute: async ({ containers }) => {
    const batch = containers.slice(0, 20);
    ensureRegistryCacheLoaded();

    const results = await Promise.all(
      batch.map(async ({ image, tag, localImageId }) => {
        // Docker lists a container's image as a bare id ("sha256:…") when its
        // tag has since been pulled to a newer image but the container wasn't
        // recreated. There is no repository to check in that case.
        if (/^sha256$/i.test(image) || /^sha256:/i.test(image)) {
          return {
            image,
            tag,
            updateAvailable: false,
            localDigest: localImageId,
            error:
              'The container runs an image whose tag has since moved (a newer image was pulled but the ' +
              'container was not recreated). Update or recreate it from the Unraid Docker tab.',
          };
        }
        try {
          const { registryUrl, tokenUrl, repo } = parseRegistry(image);
          const { remoteDigest, remoteVersion, updateAvailable } = await paced(registryUrl, `${image}:${tag}`, async () => {
            const token = await getRegistryToken(tokenUrl);
            const remoteDigest = await getRemoteConfigDigest(registryUrl, repo, tag, token);
            const updateAvailable = remoteDigest !== localImageId;
            // Only for updates: the version that will actually be installed.
            const remoteVersion = updateAvailable
              ? await getRemoteImageVersion(registryUrl, repo, remoteDigest, token)
              : null;
            return { remoteDigest, remoteVersion, updateAvailable };
          });

          return {
            image,
            tag,
            updateAvailable,
            localDigest: localImageId,
            remoteDigest,
            remoteVersion,
          };
        } catch (error) {
          return {
            image,
            tag,
            updateAvailable: false,
            localDigest: localImageId,
            error: `Registry check failed: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }),
    );

    persistRegistryCache();
    return { results };
  },
});

// ---------------------------------------------------------------------------
// Tool: Resolve Running Version From Digest
// ---------------------------------------------------------------------------

export const resolveVersionFromDigest = createTool({
  id: 'resolve-version-from-digest',
  description:
    'For Docker Hub images with floating tags (latest/nightly), fetches recent ' +
    'semver tags and finds which one has a config digest matching the local imageId. ' +
    'This reveals the actual version running under a floating tag (e.g. "v0.17.3" ' +
    'instead of just "latest"). Only works for Docker Hub images.',
  inputSchema: z.object({
    image: z.string().describe('Full image name without tag (e.g. "ollama/ollama")'),
    localDigest: z.string().describe('Local imageId / config digest from Unraid (sha256:...)'),
  }),
  outputSchema: z.object({
    resolvedVersion: z
      .string()
      .nullable()
      .describe('Semver version tag matching the local digest, or null if not found'),
    checkedTags: z.number().describe('How many tags were checked before giving up'),
    error: z.string().optional(),
  }),
  execute: async ({ image, localDigest }) => {
    try {
      const { registryUrl, tokenUrl, repo } = parseRegistry(image);

      // Only Docker Hub for now — GHCR tags API differs
      if (!tokenUrl.includes('auth.docker.io')) {
        return { resolvedVersion: null, checkedTags: 0 };
      }

      // Docker Hub tags API — sorted by last_updated so newest tags come first
      const tagsUrl = `https://hub.docker.com/v2/repositories/${repo}/tags?page_size=50&ordering=last_updated`;
      const tagsRes = await fetch(tagsUrl);
      if (!tagsRes.ok) {
        return {
          resolvedVersion: null,
          checkedTags: 0,
          error: `Docker Hub tags API ${tagsRes.status}: ${tagsRes.statusText}`,
        };
      }

      const tagsData = (await tagsRes.json()) as {
        results: Array<{ name: string }>;
      };

      // Keep only semver-looking tags; drop floating, platform-specific, and pre-release tags
      const semverTags = tagsData.results
        .map((t) => t.name)
        .filter(
          (name) =>
            /^v?\d+\.\d+/.test(name) &&
            !FLOATING_TAGS.has(name.toLowerCase()) &&
            !/-rc\d*/i.test(name) &&
            !/-beta/i.test(name) &&
            !/-alpha/i.test(name),
        )
        .slice(0, 10); // check at most 10 recent semver tags (each new one can cost a Docker Hub pull)

      const token = await getRegistryToken(tokenUrl);

      let checkedTags = 0;
      for (const semverTag of semverTags) {
        try {
          checkedTags++;
          const configDigest = await getRemoteConfigDigest(registryUrl, repo, semverTag, token);
          if (configDigest === localDigest) {
            return { resolvedVersion: semverTag, checkedTags };
          }
        } catch (err) {
          // Out of quota: stop rather than burn more pulls. Otherwise try the next tag.
          if (err instanceof RegistryRateLimitError) break;
        }
      }

      return { resolvedVersion: null, checkedTags };
    } catch (error) {
      return {
        resolvedVersion: null,
        checkedTags: 0,
        error: `Version resolution failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
});

// ---------------------------------------------------------------------------
// Tool: Search GitHub Repos
// ---------------------------------------------------------------------------

export const searchGithubRepos = createTool({
  id: 'search-github-repos',
  description:
    'Searches GitHub for repositories matching a query. Use this to discover ' +
    'the upstream GitHub repo for a Docker container when the sourceUrl label ' +
    'points to a Docker packaging repo (e.g. hotio/radarr) rather than the ' +
    'upstream app (e.g. Radarr/Radarr).',
  inputSchema: z.object({
    query: z.string().describe('Search query (e.g. "radarr" or "jellyfin media server")'),
    maxResults: z
      .number()
      .nullable()
      .describe('Max results to return (default: 5, max: 10). Pass null to use the default.'),
  }),
  outputSchema: z.object({
    results: z.array(
      z.object({
        fullName: z.string(),
        description: z.string(),
        stars: z.number(),
        url: z.string(),
        hasReleases: z.boolean(),
        archived: z.boolean().describe('True when the GitHub repo is archived (read-only / abandoned). Prefer non-archived repos.'),
      }),
    ),
    error: z.string().optional(),
  }),
  execute: async ({ query, maxResults }) => {
    const perPage = Math.min(maxResults ?? 5, 10);
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=${perPage}`;

    try {
      const headers = githubHeaders();
      const response = await fetch(url, { headers });

      if (!response.ok) {
        return {
          results: [],
          error: `GitHub Search API ${response.status}: ${response.statusText}`,
        };
      }

      const data = (await response.json()) as {
        items: Array<{
          full_name: string;
          description: string | null;
          stargazers_count: number;
          html_url: string;
          archived: boolean;
        }>;
      };

      // Quick check for releases on top results
      const results = await Promise.all(
        data.items.map(async (item) => {
          let hasReleases = false;
          try {
            const relUrl = `https://api.github.com/repos/${item.full_name}/releases?per_page=1`;
            const relRes = await fetch(relUrl, { headers });
            if (relRes.ok) {
              const rels = (await relRes.json()) as Array<unknown>;
              hasReleases = rels.length > 0;
            }
          } catch {
            // ignore — just mark as unknown
          }

          return {
            fullName: item.full_name,
            description: item.description || 'No description',
            stars: item.stargazers_count,
            url: item.html_url,
            hasReleases,
            archived: item.archived ?? false,
          };
        }),
      );

      return { results };
    } catch (error) {
      return {
        results: [],
        error: `Failed to search: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
});

// ---------------------------------------------------------------------------
// Helpers for upstream compose checking
// ---------------------------------------------------------------------------

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github.v3+json',
    'User-Agent': 'mastra-docker-update-agent',
  };
  if (process.env.GITHUB_TOKEN) {
    headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

export interface ParsedImagePin {
  /** Compose service name (e.g. "redis", "database") */
  service: string;
  /** Full image reference without digest, e.g. "redis:6.2-alpine" */
  image: string;
  /** The sha256 digest, e.g. "sha256:abc123..." */
  digest: string;
}

/**
 * Parse image references with digest pins from a docker-compose YAML string.
 * Also extracts the service name so we can match by role, not just image name.
 * Handles patterns like:
 *   redis:
 *     image: docker.io/valkey/valkey:9@sha256:abc123
 */
export function parseComposePins(yaml: string): ParsedImagePin[] {
  const pins: ParsedImagePin[] = [];
  const lines = yaml.split('\n');
  let currentService: string | null = null;
  let inServices = false;

  for (const line of lines) {
    // Detect the top-level "services:" block
    if (/^services:\s*$/.test(line)) {
      inServices = true;
      continue;
    }

    if (inServices) {
      // A top-level key under services (2-space or no indent, followed by ':')
      const serviceMatch = line.match(/^ {2}([a-zA-Z0-9_-]+):\s*$/);
      if (serviceMatch) {
        currentService = serviceMatch[1];
        continue;
      }

      // Exit services block if we hit another top-level key (no indent)
      if (/^[a-zA-Z]/.test(line) && !line.startsWith(' ')) {
        inServices = false;
        currentService = null;
        continue;
      }

      // Match image line with digest pin
      const imageMatch = line.match(/^\s+image:\s*(.+?)@(sha256:[a-f0-9]+)/);
      if (imageMatch && currentService) {
        pins.push({
          service: currentService,
          image: imageMatch[1].trim().replace(/^["']|["']$/g, ''),
          digest: imageMatch[2],
        });
      }
    }
  }

  // Fallback: if service-aware parsing found nothing, try the simple regex
  if (pins.length === 0) {
    const regex = /^\s*image:\s*(.+?)@(sha256:[a-f0-9]+)/gm;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(yaml)) !== null) {
      pins.push({
        service: 'unknown',
        image: match[1].trim().replace(/^["']|["']$/g, ''),
        digest: match[2],
      });
    }
  }

  return pins;
}

/** Keywords that signal breaking changes in release notes */
const BREAKING_KEYWORDS = [
  /\bbreaking\s*change/i,
  /\bBREAKING\b/,
  /\bmigration\s*required/i,
  /\baction\s*required/i,
  /\bdeprecated?\b/i,
  /\bremoved\b/i,
  /\b⚠️/,
  /\bdatabase\s*migration/i,
  /\bschema\s*change/i,
  /\bbackup\s*(your|the)?\s*(database|db|data)\b/i,
];

export function extractBreakingChanges(body: string, version: string): string[] {
  const lines = body.split('\n');
  const matches: string[] = [];

  for (const line of lines) {
    for (const kw of BREAKING_KEYWORDS) {
      if (kw.test(line)) {
        matches.push(`[${version}] ${line.trim()}`);
        break; // one match per line is enough
      }
    }
  }

  return matches;
}

// ---------------------------------------------------------------------------
// Tool: Update Docker Container (Unraid mutation)
// ---------------------------------------------------------------------------

/**
 * How long to wait for the updateContainer mutation before giving up on the
 * HTTP response. Unraid runs the update synchronously (pull, stop, remove,
 * recreate), so a large image can take minutes. Mutable so tests can shrink it.
 */
export const UPDATE_MUTATION_TIMING = { timeoutMs: 15 * 60_000 };

/**
 * What happened to an updateContainer call:
 *   - completed:   Unraid answered without errors. This does NOT prove the
 *                  container was updated: Unraid's update_container script exits
 *                  0 even when the pull fails or the container has no template.
 *                  Callers must check that the container's imageId changed.
 *   - in_progress: we stopped waiting (client timeout, or the 504 that Unraid's
 *                  nginx returns after 60 s), but Unraid keeps updating in the
 *                  background. Callers must poll for the new imageId.
 *   - failed:      Unraid rejected the request (GraphQL error, auth, 4xx/5xx).
 *                  Nothing was started.
 */
export type UpdateOutcome = 'completed' | 'in_progress' | 'failed';

export type UpdateDockerContainerOutput = {
  containerName: string;
  outcome: UpdateOutcome;
  success: boolean;
  message: string;
  /** imageId of the container Unraid returned, when the mutation completed. */
  newImageId?: string;
  error?: string;
};

const UPDATE_CONTAINER_MUTATION =
  'mutation UpdateContainer($id: PrefixedID!) { docker { updateContainer(id: $id) { id imageId state } } }';

/**
 * Asks Unraid to update a container via
 * `mutation { docker { updateContainer(id: PrefixedID!) } }`.
 *
 * Unraid looks the container up by its exact id (the `id` field from the
 * containers query), so we send only that. There is no fallback to other id
 * shapes: they never match, and retrying while the first update is still
 * running in the background starts overlapping updates.
 */
export const updateDockerContainer = createTool({
  id: 'update-docker-container',
  description:
    'Updates a Docker container on Unraid via the GraphQL docker.updateContainer mutation. ' +
    'The result outcome is completed, in_progress (still running on Unraid) or failed. ' +
    'Even "completed" must be confirmed by checking that the container imageId changed. ' +
    'Requires UNRAID_API_URL and UNRAID_API_KEY.',
  inputSchema: z.object({
    containerId: z.string().describe(
      'The Unraid container ID as returned by list-docker-containers (dockerId field).',
    ),
    containerName: z.string().describe('Container name as shown in Unraid (e.g. "mealie").'),
    image: z.string().describe('Full image name without tag (e.g. "ghcr.io/mealie-recipes/mealie").'),
    tag: z.string().describe('Image tag (e.g. "latest").'),
    dryRun: z
      .boolean()
      .optional()
      .describe('When true, skips the mutation and returns what would have been called.'),
  }),
  outputSchema: z.object({
    containerName: z.string(),
    outcome: z.enum(['completed', 'in_progress', 'failed']),
    success: z.boolean().describe('True when Unraid accepted the update (completed or in_progress).'),
    message: z.string(),
    newImageId: z.string().optional(),
    error: z.string().optional(),
  }),
  execute: async ({ containerId, containerName, image, tag, dryRun }): Promise<UpdateDockerContainerOutput> => {
    const apiUrl = process.env.UNRAID_API_URL;
    const apiKey = process.env.UNRAID_API_KEY;

    if (!apiUrl || !apiKey) {
      return {
        containerName,
        outcome: 'failed',
        success: false,
        message: 'Missing UNRAID_API_URL or UNRAID_API_KEY environment variable.',
        error: 'Missing UNRAID_API_URL or UNRAID_API_KEY',
      };
    }

    if (dryRun) {
      return {
        containerName,
        outcome: 'completed',
        success: true,
        message: `[dry-run] Would call docker.updateContainer(id: "${containerId}") (image=${image}:${tag})`,
      };
    }

    const failed = (error: string): UpdateDockerContainerOutput => ({
      containerName,
      outcome: 'failed',
      success: false,
      message: `Unraid rejected the update for "${containerName}": ${error}`,
      error,
    });
    const inProgress = (why: string): UpdateDockerContainerOutput => ({
      containerName,
      outcome: 'in_progress',
      success: true,
      message: `Update of "${containerName}" is still running on Unraid (${why}).`,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPDATE_MUTATION_TIMING.timeoutMs);
    try {
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ query: UPDATE_CONTAINER_MUTATION, variables: { id: containerId } }),
        signal: controller.signal,
      });

      // Unraid's nginx proxies /graphql with the default 60 s read timeout, so a
      // long pull surfaces as a 504 (or 502) while the update carries on.
      if (res.status === 504 || res.status === 502) {
        return inProgress(`HTTP ${res.status} from Unraid's proxy; the update continues in the background`);
      }

      const text = await res.text();
      let body: { data?: { docker?: { updateContainer?: { imageId?: string } } }; errors?: { message: string }[] };
      try {
        body = JSON.parse(text) as typeof body;
      } catch {
        return failed(`HTTP ${res.status}, non-JSON response: ${text.slice(0, 200)}`);
      }

      if (body.errors?.length) return failed(body.errors.map((e) => e.message).join('; '));
      if (!res.ok) return failed(`HTTP ${res.status}`);

      return {
        containerName,
        outcome: 'completed',
        success: true,
        message: `Unraid finished updating "${containerName}".`,
        newImageId: body.data?.docker?.updateContainer?.imageId,
      };
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        return inProgress(`no response after ${Math.round(UPDATE_MUTATION_TIMING.timeoutMs / 1000)} s`);
      }
      const msg = e instanceof Error ? e.message : String(e);
      // Could not connect at all: nothing was started.
      const code = (e as { cause?: { code?: string } })?.cause?.code;
      if (code && ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code)) {
        return failed(`could not reach Unraid (${code})`);
      }
      // The connection dropped after the request went out: Unraid may be
      // updating. Report in_progress so the caller checks the container.
      return inProgress(`request error: ${msg}`);
    } finally {
      clearTimeout(timer);
    }
  },
});

// ---------------------------------------------------------------------------
// Tool: Introspect Unraid Mutations
// ---------------------------------------------------------------------------

export const introspectUnraidMutations = createTool({
  id: 'introspect-unraid-mutations',
  description:
    'Runs GraphQL introspection against the Unraid API to find all mutation fields, ' +
    'including sub-fields of nested object types (e.g. mutation { docker { ... } }). ' +
    'Results are prefixed — top-level fields are shown as-is, nested fields as "docker.fieldName". ' +
    'Use this when update-docker-container reports all variants failed.',
  inputSchema: z.object({}),
  outputSchema: z.object({
    mutations: z.array(
      z.object({
        path: z.string().describe('Mutation path, e.g. "docker.updateContainer" or "createNotification"'),
        args: z.array(z.object({ name: z.string(), type: z.string() })),
      }),
    ),
    error: z.string().optional(),
  }),
  execute: async () => {
    const apiUrl = process.env.UNRAID_API_URL;
    const apiKey = process.env.UNRAID_API_KEY;

    if (!apiUrl || !apiKey) {
      return { mutations: [], error: 'Missing UNRAID_API_URL or UNRAID_API_KEY' };
    }

    type GqlType = {
      kind: string;
      name: string | null;
      ofType?: GqlType | null;
    };
    type GqlArg = { name: string; type: GqlType };
    type GqlField = { name: string; args: GqlArg[]; type: GqlType };

    function resolveTypeName(t: GqlType): string {
      if (t.name) return t.name;
      if (t.ofType) return resolveTypeName(t.ofType);
      return t.kind;
    }

    async function gql(query: string): Promise<unknown> {
      const res = await fetch(apiUrl!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey! },
        body: JSON.stringify({ query }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      return res.json();
    }

    try {
      // ── Pass 1: top-level mutation fields + their return type names ──────────
      const pass1 = (await gql(`
        query {
          __schema {
            mutationType {
              fields {
                name
                args { name type { kind name ofType { kind name ofType { kind name } } } }
                type { kind name ofType { kind name ofType { kind name } } }
              }
            }
          }
        }
      `)) as {
        data?: { __schema?: { mutationType?: { fields?: GqlField[] } } };
        errors?: { message: string }[];
      };

      if (pass1.errors?.length) {
        return { mutations: [], error: pass1.errors.map((e) => e.message).join('; ') };
      }

      const topFields = pass1.data?.__schema?.mutationType?.fields ?? [];
      const results: { path: string; args: { name: string; type: string }[] }[] = [];
      const nestedObjectTypes: { fieldName: string; typeName: string }[] = [];

      for (const f of topFields) {
        const returnTypeName = resolveTypeName(f.type);
        const isObjectType = f.type.kind === 'OBJECT' ||
          (f.type.kind === 'NON_NULL' && f.type.ofType?.kind === 'OBJECT');

        if (isObjectType && f.args.length === 0) {
          // Nested namespace (like `docker`) — drill in with pass 2
          nestedObjectTypes.push({ fieldName: f.name, typeName: returnTypeName });
        } else {
          results.push({
            path: f.name,
            args: f.args.map((a) => ({ name: a.name, type: resolveTypeName(a.type) })),
          });
        }
      }

      // ── Pass 2: resolve sub-fields of each nested object type ───────────────
      for (const { fieldName, typeName } of nestedObjectTypes) {
        if (!typeName) continue;
        try {
          const pass2 = (await gql(`
            query {
              __type(name: "${typeName}") {
                fields {
                  name
                  args { name type { kind name ofType { kind name ofType { kind name } } } }
                }
              }
            }
          `)) as {
            data?: { __type?: { fields?: GqlField[] } };
            errors?: { message: string }[];
          };

          const subFields = pass2.data?.__type?.fields ?? [];
          for (const sf of subFields) {
            results.push({
              path: `${fieldName}.${sf.name}`,
              args: sf.args.map((a) => ({ name: a.name, type: resolveTypeName(a.type) })),
            });
          }
        } catch {
          // sub-type lookup failed — just note the parent with no args
          results.push({ path: `${fieldName}.*`, args: [] });
        }
      }

      // Sort: docker/container matches first, then alphabetical
      results.sort((a, b) => {
        const aRel = /docker|container/i.test(a.path) ? 0 : 1;
        const bRel = /docker|container/i.test(b.path) ? 0 : 1;
        if (aRel !== bRel) return aRel - bRel;
        return a.path.localeCompare(b.path);
      });

      return { mutations: results };
    } catch (error) {
      return {
        mutations: [],
        error: `Introspection failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
});

// ---------------------------------------------------------------------------
// Tool: Check Upstream Compose File
// ---------------------------------------------------------------------------

export const checkUpstreamCompose = createTool({
  id: 'check-upstream-compose',
  description:
    'Fetches the latest docker-compose file from an upstream GitHub project (via release ' +
    'assets or repo tree) and compares digest-pinned image references against your current ' +
    'pins. Also scans all release notes between your current version and the latest for ' +
    'breaking changes, migration requirements, and deprecations. Use this for digest-pinned ' +
    'containers to determine if the upstream project recommends updating the compose file.',
  inputSchema: z.object({
    owner: z.string().describe('GitHub repo owner (e.g. "immich-app")'),
    repo: z.string().describe('GitHub repo name (e.g. "immich")'),
    composePath: z
      .string()
      .nullable()
      .describe(
        'Path to compose file in the repo (e.g. "docker-compose.yml"). ' +
        'The tool first checks release assets for this filename, then falls back to repo contents at the release tag. ' +
        'Defaults to "docker-compose.yml". Pass null to use the default.',
      ),
    currentVersion: z
      .string()
      .nullable()
      .describe(
        'Your current version/release tag (e.g. "v1.120.0"). If provided, all releases between ' +
        'this version and latest are scanned for breaking changes. Pass null to check only the latest release.',
      ),
    currentPins: z
      .array(
        z.object({
          service: z
            .string()
            .describe('Compose service name (e.g. "redis", "database")'),
          image: z
            .string()
            .describe('Full image reference without digest (e.g. "docker.io/redis:6.2-alpine")'),
          digest: z
            .string()
            .describe('Current sha256 digest pin from your compose file'),
        }),
      )
      .nullable()
      .describe('Your current digest pins to compare against the upstream compose file. Include service names from your compose. Pass null if not comparing pins.'),
  }),
  outputSchema: z.object({
    latestVersion: z.string(),
    currentVersion: z.string().optional(),
    composeFound: z.boolean(),
    composeSource: z
      .string()
      .optional()
      .describe('Where the compose file was fetched from (release asset or repo path)'),
    pinComparison: z.array(
      z.object({
        service: z.string().describe('Compose service name'),
        upstreamImage: z.string(),
        yourImage: z.string().optional(),
        imageChanged: z.boolean().describe('True if the upstream uses a completely different image than yours'),
        upstreamDigest: z.string(),
        yourDigest: z.string().optional(),
        digestChanged: z.boolean().describe('True if digests differ (either image swap or rebuild)'),
        summary: z.string().describe('Human-readable summary of what changed for this service'),
      }),
    ),
    breakingChanges: z
      .array(z.string())
      .describe('Lines from release notes that mention breaking changes, prefixed with version'),
    releasesBetween: z
      .array(
        z.object({
          version: z.string(),
          date: z.string(),
          highlights: z.string(),
          hasBreakingIndicators: z.boolean(),
        }),
      )
      .describe('All releases between currentVersion and latest, summarized'),
    error: z.string().optional(),
  }),
  execute: async ({ owner, repo, composePath, currentVersion, currentPins }) => {
    composePath = composePath ?? 'docker-compose.yml';
    const headers = githubHeaders();
    const repoSlug = `${owner}/${repo}`;

    try {
      // ----- Step 1: Get latest release -----
      const latestRes = await fetch(
        `https://api.github.com/repos/${repoSlug}/releases/latest`,
        { headers },
      );
      if (!latestRes.ok) {
        return {
          latestVersion: '',
          composeFound: false,
          pinComparison: [],
          breakingChanges: [],
          releasesBetween: [],
          error: `Failed to fetch latest release: ${latestRes.status} ${latestRes.statusText}`,
        };
      }
      const latestRelease = (await latestRes.json()) as {
        tag_name: string;
        body: string | null;
        published_at: string;
        assets: Array<{ name: string; browser_download_url: string }>;
      };
      const latestVersion = latestRelease.tag_name;

      // ----- Step 2: Fetch compose file -----
      let composeYaml: string | null = null;
      let composeSource: string | null = null;
      const composeFilename = composePath.split('/').pop() ?? composePath;

      // Try release assets first
      const asset = latestRelease.assets.find(
        (a) => a.name === composeFilename || a.name === composePath,
      );
      if (asset) {
        const assetRes = await fetch(asset.browser_download_url, {
          headers: { 'User-Agent': 'mastra-docker-update-agent' },
        });
        if (assetRes.ok) {
          composeYaml = await assetRes.text();
          composeSource = `release asset: ${asset.name} (${latestVersion})`;
        }
      }

      // Fallback: fetch from repo tree at the release tag
      if (!composeYaml) {
        const contentsRes = await fetch(
          `https://api.github.com/repos/${repoSlug}/contents/${composePath}?ref=${latestVersion}`,
          { headers: { ...headers, Accept: 'application/vnd.github.v3.raw' } },
        );
        if (contentsRes.ok) {
          composeYaml = await contentsRes.text();
          composeSource = `repo file: ${composePath} @ ${latestVersion}`;
        }
      }

      // Also try without 'v' prefix if tag-based lookup failed
      if (!composeYaml && latestVersion.startsWith('v')) {
        const altTag = latestVersion.slice(1);
        const contentsRes = await fetch(
          `https://api.github.com/repos/${repoSlug}/contents/${composePath}?ref=${altTag}`,
          { headers: { ...headers, Accept: 'application/vnd.github.v3.raw' } },
        );
        if (contentsRes.ok) {
          composeYaml = await contentsRes.text();
          composeSource = `repo file: ${composePath} @ ${altTag}`;
        }
      }

      // ----- Step 3: Parse and compare pins -----
      let pinComparison: Array<{
        service: string;
        upstreamImage: string;
        yourImage?: string;
        imageChanged: boolean;
        upstreamDigest: string;
        yourDigest?: string;
        digestChanged: boolean;
        summary: string;
      }> = [];

      if (composeYaml) {
        const upstreamPins = parseComposePins(composeYaml);

        const normalizeImage = (img: string) =>
          img.replace(/^(docker\.io|index\.docker\.io)\//, '');

        pinComparison = upstreamPins.map((up) => {
          const normalizedUpImage = normalizeImage(up.image);

          // Match by service name first, then fall back to image name
          const matchByService = currentPins?.find((cp) => cp.service === up.service);
          const matchByImage = currentPins?.find(
            (cp) => normalizeImage(cp.image) === normalizedUpImage,
          );
          const match = matchByService ?? matchByImage;

          if (!match) {
            return {
              service: up.service,
              upstreamImage: up.image,
              imageChanged: false,
              upstreamDigest: up.digest,
              digestChanged: false,
              summary: 'New pinned service in upstream compose (not in your current file)',
            };
          }

          const normalizedYourImage = normalizeImage(match.image);
          const imageSwapped = normalizedUpImage !== normalizedYourImage;
          const digestDiffers = match.digest !== up.digest;

          let summary: string;
          if (imageSwapped) {
            summary = `IMAGE REPLACED: upstream switched from ${match.image} to ${up.image}. This is a significant change — review migration notes.`;
          } else if (digestDiffers) {
            summary = `Digest updated: same image (${up.image}) but tag was rebuilt with new pin.`;
          } else {
            summary = 'No change — your pin matches upstream.';
          }

          return {
            service: up.service,
            upstreamImage: up.image,
            yourImage: match.image,
            imageChanged: imageSwapped,
            upstreamDigest: up.digest,
            yourDigest: match.digest,
            digestChanged: digestDiffers || imageSwapped,
            summary,
          };
        });
      }

      // ----- Step 4: Fetch releases between current and latest -----
      const allBreakingChanges: string[] = [];
      const releasesBetween: Array<{
        version: string;
        date: string;
        highlights: string;
        hasBreakingIndicators: boolean;
      }> = [];

      if (currentVersion && currentVersion !== latestVersion) {
        // Fetch up to 30 releases and filter to those between current and latest
        let page = 1;
        let foundCurrent = false;
        const maxPages = 3; // up to 90 releases

        while (!foundCurrent && page <= maxPages) {
          const relRes = await fetch(
            `https://api.github.com/repos/${repoSlug}/releases?per_page=30&page=${page}`,
            { headers },
          );
          if (!relRes.ok) break;

          const releases = (await relRes.json()) as Array<{
            tag_name: string;
            published_at: string;
            body: string | null;
            prerelease: boolean;
            draft: boolean;
          }>;
          if (releases.length === 0) break;

          for (const rel of releases) {
            // Skip the current version itself — we want releases AFTER it
            if (rel.tag_name === currentVersion) {
              foundCurrent = true;
              break;
            }
            // Skip pre-releases and drafts
            if (rel.prerelease || rel.draft) continue;

            const body = rel.body || '';
            const breaking = extractBreakingChanges(body, rel.tag_name);
            allBreakingChanges.push(...breaking);

            releasesBetween.push({
              version: rel.tag_name,
              date: rel.published_at,
              highlights: body.slice(0, 300),
              hasBreakingIndicators: breaking.length > 0,
            });
          }

          page++;
        }
      } else {
        // No current version — just check the latest release notes
        const body = latestRelease.body || '';
        const breaking = extractBreakingChanges(body, latestVersion);
        allBreakingChanges.push(...breaking);
      }

      return {
        latestVersion,
        currentVersion: currentVersion ?? undefined,
        composeFound: composeYaml !== null,
        composeSource: composeSource ?? undefined,
        pinComparison,
        breakingChanges: allBreakingChanges,
        releasesBetween,
      };
    } catch (error) {
      return {
        latestVersion: '',
        composeFound: false,
        pinComparison: [],
        breakingChanges: [],
        releasesBetween: [],
        error: `Failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
});