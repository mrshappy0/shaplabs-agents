/**
 * Docker Update Cycle Workflow (docker-update-cycle-workflow)
 *
 *   list-containers          → Unraid GraphQL (deterministic)
 *   check-registry           → registry digests vs local imageId (deterministic)
 *   merge-and-split          → needsUpdate / digestPinned / upToDate / errors
 *   resolve-running-versions → find the semver behind floating tags
 *   fetch-changelogs         → GitHub releases + upstream compose pins
 *   classify-updates         → fixed rules decide; the LLM only summarises
 *                              changelogs and may escalate safe → reviewFirst
 *   auto-apply-safe-updates  → starts dockerApplyUpdatesWorkflow (unless autoApply: false)
 *   notify-discord           → posts the report
 */

import type { Mastra } from '@mastra/core/mastra';
import { createWorkflow, createStep } from '@mastra/core/workflows';
import { noopObserve } from '@mastra/core/tools';
import { z } from 'zod';
import {
  listDockerContainers,
  checkRegistryUpdates,
  checkGithubReleases,
  checkUpstreamCompose,
  searchGithubRepos,
  resolveVersionFromDigest,
  takeRegistryStats,
  FLOATING_TAGS,
  notUpdatableByUnraid,
  type CheckRegistryUpdatesOutput,
  type ResolveVersionOutput,
} from '../tools/docker-tools';
import { notifyUpdateReport, type NotifyMode } from '../../utils/discord-tools';
import { appCheckCovers, runAppChecks } from '../../utils/app-checks';
import { updateLog } from '../../utils/update-log';
import {
  PRERELEASE_MARK,
  changelogBetween,
  classifyUpdate,
  compareVersions,
  describeDays,
  headline,
  isPrerelease,
  normalizeVersion,
  rebuildDaysFromEnv,
  reviewAlwaysFromEnv,
} from '../../utils/update-rules';
import { SUMMARY_TIMEOUT } from '../agents/timeouts';
import { recordLlmFailure, recordLlmSuccess } from '../../autonomy/llm-health';
import { CHEAP_MODEL } from '../../autonomy/models';

// Minimal execution context for calling a tool's `execute` directly from a
// workflow step. These tools read env vars + their input, not the context;
// `observe` is the one required field, and `noopObserve` is Mastra's built-in
// no-op for when there's no active tracing context.
const toolCtx = { observe: noopObserve };

// ── Output schema ─────────────────────────────────────────────────────────────
// Defined here rather than in an agent file — the workflow owns this type now.

const containerUpdateItem = z.object({
  containerName: z.string().describe("Exact container name as shown in Unraid"),
  currentVersion: z.string().describe("Currently running version or tag (e.g. '3.4.1' or 'latest@sha256:...')"),
  latestVersion: z.string().describe("Latest available version or tag from the registry / GitHub"),
  changesSummary: z.string().describe("One-sentence summary of what changed in this release"),
  githubRepo: z.string().optional().describe("Upstream GitHub repo in owner/repo format, e.g. 'Radarr/Radarr'"),
  info: z.array(z.string()).optional().describe('Worth knowing, but no action needed (shown with the update)'),
});

export const dockerReportSchema = z.object({
  summary: z.object({
    checkedAt: z.string().describe("ISO 8601 timestamp when the check completed"),
    totalContainers: z.number().int().describe("Total containers returned by list-docker-containers"),
    upToDate: z.number().int().describe("Containers whose local digest matches the registry"),
    updatesAvailable: z.number().int().describe("Non-digest-pinned containers with a confirmed update"),
    composePinsToReview: z.number().int().describe("Digest-pinned containers whose upstream compose changed"),
    registryErrors: z.number().int().describe("Containers that could not be checked due to a registry error"),
    headline: z.string().describe("Human-readable one-liner, e.g. 'Checked 38/38: 2 safe updates, 1 review first'"),
  }),
  safeToUpdate: z.array(
    containerUpdateItem.extend({
      notes: z.string().optional().describe("Any optional context (e.g. 'pinned version tag — update via Unraid template')"),
    })
  ).describe("Updates confirmed safe to apply — patch/bugfix releases with no breaking changes"),
  reviewFirst: z.array(
    containerUpdateItem.extend({
      warnings: z.array(z.string()).describe("Specific things the user must check before updating — DB migrations, breaking config changes, etc."),
    })
  ).describe("Updates that need attention before applying — major bumps, migrations, deprecations"),
  skip: z.array(z.object({
    containerName: z.string(),
    latestVersion: z.string().optional().describe("Pre-release or problematic version string"),
    reason: z.string().describe("Why this update is being skipped: alpha/beta/RC, known issue, draft release, etc."),
  })).describe("Releases to skip — pre-release, draft, or flagged with known issues"),
  composePinUpdates: z.array(z.object({
    containerName: z.string().describe("The pinned container name in Unraid (e.g. 'immich_redis_vault')"),
    serviceName: z.string().describe("Service name in the upstream compose file (e.g. 'redis', 'database')"),
    parentProject: z.string().describe("GitHub repo that owns the compose file, e.g. 'immich-app/immich'"),
    imageChanged: z.boolean().describe("True when the upstream replaced the image entirely (e.g. redis → valkey)"),
    digestChanged: z.boolean().describe("True when the same image was rebuilt with a new digest"),
    currentImage: z.string().describe("The image currently pinned (e.g. 'redis:6.2-alpine')"),
    newImage: z.string().optional().describe("New image recommended by upstream — only present when imageChanged is true"),
    notes: z.string().describe("What action the user should take and any relevant migration context"),
    hasMigrationDocs: z.boolean().optional().describe("Whether the upstream release references migration documentation"),
  })).describe("Digest-pinned containers managed by an upstream compose file — cannot be updated via Unraid UI"),
  registryErrors: z.array(z.object({
    containerName: z.string(),
    error: z.string().describe("The registry error message"),
    fallbackAssessment: z.string().optional().describe("Best-effort assessment using runningVersion vs GitHub releases when registry failed"),
  })).describe("Containers that could not be registry-checked — listed separately so nothing is silently missed"),
  upToDate: z.array(z.string()).describe("Names of containers confirmed up to date — kept as a flat list to avoid noise"),
  leftToYou: z
    .array(z.string())
    .optional()
    .describe("Containers not checked at all: compose stacks and containers without an Unraid template, which the owner updates by hand"),
  discordMessageId: z.string().optional().describe("The Discord message the report was posted as, if any"),
});

export type DockerReport = z.infer<typeof dockerReportSchema>;

// ── Shared schemas ────────────────────────────────────────────────────────────

const containerSchema = z.object({
  name: z.string(),
  image: z.string(),
  tag: z.string(),
  imageId: z.string(),
  digestPin: z.string().nullable(),
  runningVersion: z.string().nullable(),
  state: z.string(),
  status: z.string(),
  sourceUrl: z.string().nullable(),
  templatePath: z.string().nullable(),
  composeProject: z.string().nullable().optional(),
  composeFile: z.string().nullable().optional(),
  /** App version declared by the new image's labels (set once an update is found). */
  remoteVersion: z.string().nullable().optional(),
});

type Container = z.infer<typeof containerSchema>;

const registryResultSchema = z.object({
  image: z.string(),
  tag: z.string(),
  updateAvailable: z.boolean(),
  localDigest: z.string(),
  remoteDigest: z.string().optional(),
  remoteVersion: z.string().nullable().optional(),
  error: z.string().optional(),
});

const containerWithChangelogSchema = containerSchema.extend({
  remoteDigest: z.string().optional(),
  githubRepo: z.string().optional(),
  changelog: z.string().optional(),
  changelogError: z.string().optional(),
  latestVersion: z.string().optional(),
});

const digestPinnedWithComposeSchema = containerSchema.extend({
  composeOwner: z.string().optional(),
  composeRepo: z.string().optional(),
  composeCheck: z
    .object({
      latestVersion: z.string(),
      composeFound: z.boolean(),
      pinComparison: z.array(
        z.object({
          service: z.string(),
          upstreamImage: z.string(),
          yourImage: z.string().optional(),
          imageChanged: z.boolean(),
          upstreamDigest: z.string(),
          yourDigest: z.string().optional(),
          digestChanged: z.boolean(),
          summary: z.string(),
        }),
      ),
      breakingChanges: z.array(z.string()),
      error: z.string().optional(),
    })
    .optional(),
});

// ── Compose-managed project map ──────────────────────────────────────────────
//
// Only used for digest-pinned containers that are managed by an upstream
// compose file. GitHub repo lookup for changelog fetching is always done
// dynamically via searchGithubRepos.

/**
 * Known compose-managed projects: containers whose images are digest-pinned
 * inside an upstream compose file that the project maintains.
 * Key = the GitHub org/owner whose containers we recognise.
 */
const COMPOSE_MANAGED_PROJECTS: Record<string, { owner: string; repo: string; composePath: string }> = {
  'immich-app': { owner: 'immich-app', repo: 'immich', composePath: 'docker-compose.yml' },
};

// ── Step 1: List containers ───────────────────────────────────────────────────

const listContainersStep = createStep({
  id: 'list-containers',
  description: 'Fetches all Docker containers from the Unraid server (deterministic tool call)',
  inputSchema: z.object({
    stateFilter: z
      .enum(['running', 'exited', 'all'])
      .optional()
      .describe('Filter containers by state. Defaults to "all".'),
  }),
  outputSchema: z.object({
    containers: z.array(containerSchema),
    totalCount: z.number(),
    error: z.string().optional(),
  }),
  execute: async ({ inputData, getInitData }) => {
    const init = (getInitData() ?? {}) as { autoApply?: boolean; notify?: string };
    takeRegistryStats(); // start this check's registry counts from zero
    updateLog('check.start', { autoApply: init.autoApply ?? true, notify: init.notify ?? 'always' });
    // Tools are called with an empty context — they use env vars, not requestContext.
    type Output = { containers: z.infer<typeof containerSchema>[]; totalCount: number; error?: string };
    const result = (await listDockerContainers.execute!(
      { stateFilter: inputData.stateFilter ?? null },
      toolCtx,
    )) as Output;
    return result;
  },
});

// ── Step 2: Check registry for the containers Unraid can update ───────────────
//
// Compose stacks and containers without an Unraid template are left out
// entirely: Unraid can't update them and the owner updates them by hand, so
// checking them only spends registry quota (ghcr.io limits bursts) and adds
// noise. They are named once in the report's footer.

const checkRegistryStep = createStep({
  id: 'check-registry',
  description:
    'Checks Docker registries, in batches of 20, for every container Unraid can update ' +
    '(compose stacks and template-less containers are left to the owner and not checked). ' +
    'This is the source of truth for update availability — digest comparison never lies. ' +
    '(deterministic tool call)',
  inputSchema: z.object({
    containers: z.array(containerSchema),
    totalCount: z.number(),
    error: z.string().optional(),
  }),
  outputSchema: z.object({
    containers: z.array(containerSchema),
    totalCount: z.number(),
    registryResults: z.array(registryResultSchema),
    leftToYou: z.array(z.string()),
  }),
  execute: async ({ inputData }) => {
    const containers = inputData.containers.filter((c) => !notUpdatableByUnraid(c));
    const leftToYou = inputData.containers
      .filter((c) => notUpdatableByUnraid(c))
      .map((c) => c.name)
      .sort();
    const totalCount = containers.length;

    // Batch into groups of 20 (tool limit)
    const BATCH_SIZE = 20;
    const allResults: z.infer<typeof registryResultSchema>[] = [];

    for (let i = 0; i < containers.length; i += BATCH_SIZE) {
      const batch = containers.slice(i, i + BATCH_SIZE);
      const result = (await checkRegistryUpdates.execute!(
        {
          containers: batch.map((c) => ({
            image: c.image,
            tag: c.tag,
            localImageId: c.imageId,
          })),
        },
        toolCtx,
      )) as CheckRegistryUpdatesOutput;
      allResults.push(...result.results);
    }

    return {
      containers,
      totalCount,
      registryResults: allResults,
      leftToYou,
    };
  },
});

// ── Step 3: Merge and split into categories ───────────────────────────────────

const mergeAndSplitStep = createStep({
  id: 'merge-and-split',
  description:
    'Joins containers with registry results and splits into four categories: ' +
    'needsUpdate, digestPinned, upToDate, registryErrors. ' +
    'Pure deterministic logic — no I/O, no AI.',
  inputSchema: z.object({
    containers: z.array(containerSchema),
    totalCount: z.number(),
    registryResults: z.array(registryResultSchema),
  }),
  outputSchema: z.object({
    needsUpdate: z.array(
      containerSchema.extend({ remoteDigest: z.string() }),
    ),
    digestPinned: z.array(containerSchema),
    upToDate: z.array(z.string()), // container names
    registryErrors: z.array(
      z.object({ containerName: z.string(), image: z.string(), error: z.string() }),
    ),
    totalCount: z.number(),
  }),
  execute: async ({ inputData }) => {
    const { containers, totalCount, registryResults } = inputData;

    // Build a lookup from "image:tag" → registry result
    const resultMap = new Map<string, z.infer<typeof registryResultSchema>>();
    for (const r of registryResults) {
      resultMap.set(`${r.image}:${r.tag}`, r);
    }

    const needsUpdate: Array<Container & { remoteDigest: string }> = [];
    const digestPinned: Container[] = [];
    const upToDate: string[] = [];
    const registryErrors: Array<{ containerName: string; image: string; error: string }> = [];

    for (const container of containers) {
      const key = `${container.image}:${container.tag}`;
      const result = resultMap.get(key);

      if (!result) {
        // No registry result found — treat as error
        registryErrors.push({
          containerName: container.name,
          image: container.image,
          error: 'No registry result returned for this container',
        });
        continue;
      }

      if (result.error) {
        registryErrors.push({
          containerName: container.name,
          image: container.image,
          error: result.error,
        });
        continue;
      }

      // Digest-pinned containers get their own section — they can't be updated
      // via Unraid UI regardless of what the registry says.
      if (container.digestPin) {
        digestPinned.push(container);
        continue;
      }

      if (result.updateAvailable) {
        needsUpdate.push({ ...container, remoteDigest: result.remoteDigest ?? '', remoteVersion: result.remoteVersion ?? null });
      } else {
        upToDate.push(container.name);
      }
    }

    return {
      needsUpdate,
      digestPinned,
      upToDate,
      registryErrors,
      totalCount,
    };
  },
});

// ── Step 3.5: Resolve running versions for floating-tag containers ──────────────
//
// For containers tagged 'latest'/'nightly' with no runningVersion label, we
// cross-reference the local image digest against all recent semver tags on
// Docker Hub to find which exact version is actually running.
// This turns "latest → v0.17.7" into "v0.17.3 → v0.17.7" with full changelog.

const resolveRunningVersionsStep = createStep({
  id: 'resolve-running-versions',
  description:
    'For containers with a floating tag (latest/nightly) and no runningVersion, ' +
    'checks Docker Hub tags to find which semver version matches the local image digest. ' +
    'Enriches runningVersion so classifyUpdatesStep can report the real version gap.',
  inputSchema: z.object({
    needsUpdate: z.array(containerSchema.extend({ remoteDigest: z.string() })),
    digestPinned: z.array(containerSchema),
    upToDate: z.array(z.string()),
    registryErrors: z.array(
      z.object({ containerName: z.string(), image: z.string(), error: z.string() }),
    ),
    totalCount: z.number(),
  }),
  outputSchema: z.object({
    needsUpdate: z.array(containerSchema.extend({ remoteDigest: z.string() })),
    digestPinned: z.array(containerSchema),
    upToDate: z.array(z.string()),
    registryErrors: z.array(
      z.object({ containerName: z.string(), image: z.string(), error: z.string() }),
    ),
    totalCount: z.number(),
  }),
  execute: async ({ inputData }) => {
    const { needsUpdate, digestPinned, upToDate, registryErrors, totalCount } = inputData;

    const enriched = await Promise.all(
      needsUpdate.map(async (container) => {
        // Only attempt resolution when: floating tag + no version label + Docker Hub image
        if (
          container.runningVersion !== null ||
          !FLOATING_TAGS.has(container.tag.toLowerCase()) ||
          container.digestPin
        ) {
          return container;
        }

        try {
          const result = (await resolveVersionFromDigest.execute!(
            { image: container.image, localDigest: container.imageId },
            toolCtx,
          )) as ResolveVersionOutput;

          if (result.resolvedVersion) {
            // Strip leading 'v' to match label-sourced runningVersion format (e.g. "0.17.5" not "v0.17.5")
            const normalized = result.resolvedVersion.replace(/^v/, '');
            return { ...container, runningVersion: normalized };
          }
        } catch {
          // Resolution failed — keep original container unchanged
        }

        return container;
      }),
    );

    return { needsUpdate: enriched, digestPinned, upToDate, registryErrors, totalCount };
  },
});

// ── Step 4: Fetch changelogs ──────────────────────────────────────────────────

const fetchChangelogsStep = createStep({
  id: 'fetch-changelogs',
  description:
    'Resolves GitHub repos for containers needing updates (using known patterns, ' +
    'not AI), fetches release notes, and checks upstream compose files for ' +
    'digest-pinned containers. (deterministic tool calls)',
  inputSchema: z.object({
    needsUpdate: z.array(containerSchema.extend({ remoteDigest: z.string() })),
    digestPinned: z.array(containerSchema),
    upToDate: z.array(z.string()),
    registryErrors: z.array(
      z.object({ containerName: z.string(), image: z.string(), error: z.string() }),
    ),
    totalCount: z.number(),
  }),
  outputSchema: z.object({
    needsUpdateWithChangelogs: z.array(containerWithChangelogSchema),
    digestPinnedWithCompose: z.array(digestPinnedWithComposeSchema),
    upToDate: z.array(z.string()),
    registryErrors: z.array(
      z.object({ containerName: z.string(), image: z.string(), error: z.string() }),
    ),
    totalCount: z.number(),
    checkedAt: z.string(),
  }),
  execute: async ({ inputData }) => {
    const { needsUpdate, digestPinned, upToDate, registryErrors, totalCount } = inputData;

    // ── Fetch changelogs for containers needing updates ──
    // De-duplicate repos so we don't call GitHub API multiple times for
    // containers that share an upstream (e.g. immich-server + immich-ml).
    const repoChangelogs = new Map<
      string,
      { latestVersion: string; changelog: string; error?: string }
    >();

    const needsUpdateWithChangelogs = await Promise.all(
      needsUpdate.map(async (container) => {
        // Resolve the GitHub repo for this container — 100% dynamic, no hardcoded maps.
        //
        // Resolution priority:
        //   1. sourceUrl label: if it's a github.com URL pointing directly to an
        //      upstream repo (not a packaging/docker-only repo), try it first.
        //   2. Dynamic GitHub search on the bare image name, skipping archived repos.
        //
        // Any failure is captured in changelogError and surfaced in the output.
        const appName = container.image.split('/').pop() ?? container.image;

        type GitHubOutput = { releases: { tagName: string; name: string; publishedAt: string; isPreRelease: boolean; isDraft: boolean; body: string; url: string }[]; error?: string };
        type SearchOutput = { results: { fullName: string; stars: number; hasReleases: boolean; archived: boolean }[]; error?: string };

        /** Fetch releases for owner/repo, caching by repoKey. */
        const fetchForRepo = async (repoKey: string) => {
          if (!repoChangelogs.has(repoKey)) {
            const [owner, repo] = repoKey.split('/');
            const ghResult = (await checkGithubReleases.execute!(
              { owner, repo, count: 10 },
              toolCtx,
            )) as GitHubOutput;
            if (ghResult.error) {
              repoChangelogs.set(repoKey, { latestVersion: '', changelog: '', error: ghResult.error });
            } else {
              const latest = ghResult.releases.find((r) => !r.isPreRelease && !r.isDraft);
              repoChangelogs.set(repoKey, {
                latestVersion: latest?.tagName ?? '',
                // Pre-releases are marked so the classify step can leave them out.
                changelog: ghResult.releases
                  .filter((r) => !r.isDraft)
                  .map(
                    (r) =>
                      `## ${r.tagName} (${r.publishedAt.slice(0, 10)})${r.isPreRelease ? ` ${PRERELEASE_MARK}` : ''}\n${r.body}`,
                  )
                  .join('\n\n'),
              });
            }
          }
          return repoChangelogs.get(repoKey)!;
        };

        /**
         * Extract "owner/repo" from a GitHub URL, or null if it's not a
         * recognisable upstream repo URL (e.g. a packaging-only repo like
         * "linuxserver/docker-*" or "hotio/*").
         */
        const parseGithubOwnerRepo = (url: string | null): string | null => {
          if (!url) return null;
          const m = url.match(/github\.com\/([^/]+)\/([^/?#]+)/);
          if (!m) return null;
          // Skip obvious Docker-packaging repos — they don't have upstream releases
          const owner = m[1].toLowerCase();
          const repo = m[2].toLowerCase().replace(/\.git$/, '');
          if (
            owner === 'linuxserver' ||
            owner === 'hotio' ||
            repo.startsWith('docker-') ||
            repo === 'docker'
          ) return null;
          return `${m[1]}/${m[2].replace(/\.git$/, '')}`;
        };

        /**
         * Validate that a GitHub repo name is a plausible match for this
         * container's app name (avoids accepting totally unrelated popular repos).
         */
        const isPlausibleMatch = (repoFullName: string) => {
          const appNameLower = appName.toLowerCase().replace(/[^a-z0-9]/g, '');
          const [owner, repo] = repoFullName.toLowerCase().split('/');
          const combined = `${owner}${repo}`;
          for (let len = Math.min(appNameLower.length, 8); len >= 4; len--) {
            if (combined.includes(appNameLower.slice(0, len))) return true;
          }
          return false;
        };

        try {
          // ── 1. sourceUrl direct lookup ──
          // Many containers set org.opencontainers.image.source to the real
          // upstream GitHub repo. Try it first if it looks legit.
          const sourceRepo = parseGithubOwnerRepo(container.sourceUrl);
          if (sourceRepo) {
            const cached = await fetchForRepo(sourceRepo);
            // A repo whose recent releases are all pre-releases (Sonarr during
            // its v5 beta) is still the right repo; it just has no stable latest.
            if (!cached.error && (cached.latestVersion || cached.changelog)) {
              return {
                ...container,
                githubRepo: sourceRepo,
                changelog: cached.changelog,
                latestVersion: cached.latestVersion || undefined,
              };
            }
            // sourceUrl led somewhere valid but had no releases — fall through to search
          }

          // ── 2. Dynamic GitHub search ──
          // Skip archived repos (renamed/abandoned — their releases are stale).
          const searchResult = (await searchGithubRepos.execute!(
            { query: appName, maxResults: 5 },
            toolCtx,
          )) as SearchOutput;

          const best = searchResult.results.find(
            (r) => r.hasReleases && !r.archived && isPlausibleMatch(r.fullName),
          );

          if (best) {
            const cached = await fetchForRepo(best.fullName);
            return {
              ...container,
              githubRepo: best.fullName,
              changelog: cached.error ? undefined : cached.changelog,
              changelogError: cached.error
                ? `GitHub repo found (${best.fullName}) but releases fetch failed: ${cached.error}`
                : undefined,
              latestVersion: cached.latestVersion || undefined,
            };
          }

          // Search found results but all were archived or implausible — surface that.
          const archivedMatches = searchResult.results.filter(
            (r) => r.archived && isPlausibleMatch(r.fullName),
          );
          if (archivedMatches.length > 0) {
            return {
              ...container,
              githubRepo: undefined,
              changelog: undefined,
              changelogError:
                `GitHub search found only archived repos for "${appName}" ` +
                `(${archivedMatches.map((r) => r.fullName).join(', ')}) — ` +
                `the project may have been renamed or moved. Check Docker Hub or the project site manually.`,
            };
          }
        } catch (err) {
          return {
            ...container,
            githubRepo: undefined,
            changelog: undefined,
            changelogError: `GitHub lookup failed for "${container.image}": ${err instanceof Error ? err.message : String(err)}`,
          };
        }

        return {
          ...container,
          githubRepo: undefined,
          changelog: undefined,
          changelogError: `No matching GitHub repo found for image "${container.image}" — check Docker Hub or the project site manually.`,
        };
      }),
    );

    // ── Check upstream compose files for digest-pinned containers ──
    // Group digest-pinned containers by their parent compose project.
    type ComposeProject = { owner: string; repo: string; composePath: string };
    const composeGroups = new Map<
      string, // "owner/repo"
      { project: ComposeProject; containers: Container[] }
    >();

    for (const container of digestPinned) {
      // Identify the parent compose project by checking image name or container name
      // against our known compose-managed projects.
      for (const [imageFragment, project] of Object.entries(COMPOSE_MANAGED_PROJECTS)) {
        if (
          container.image.includes(imageFragment) ||
          container.name.toLowerCase().includes(imageFragment.split('/')[0])
        ) {
          const key = `${project.owner}/${project.repo}`;
          if (!composeGroups.has(key)) {
            composeGroups.set(key, { project, containers: [] });
          }
          composeGroups.get(key)!.containers.push(container);
          break;
        }
      }
    }

    type ComposeOutput = {
      latestVersion: string; composeFound: boolean; composePath?: string; composeSource?: string;
      pinComparison: { service: string; upstreamImage: string; yourImage?: string; imageChanged: boolean; upstreamDigest: string; yourDigest?: string; digestChanged: boolean; summary: string }[];
      breakingChanges: string[]; releasesBetween: { version: string; date: string; highlights: string; hasBreakingIndicators: boolean }[];
      error?: string;
    };
    // Fetch compose check once per project, cache the result
    const composeResults = new Map<string, ComposeOutput>();
    for (const [key, { project, containers }] of composeGroups) {
      try {
        const pins = containers
          .filter((c) => c.digestPin)
          .map((c) => {
            // Best-effort service name: use container name suffix after last underscore
            const parts = c.name.split('_');
            const service = parts[parts.length - 1] ?? c.name;
            // image reference without the digest
            const baseRef = c.image + (c.tag !== 'latest' ? `:${c.tag}` : '');
            return { service, image: baseRef, digest: c.digestPin! };
          });

        const result = (await checkUpstreamCompose.execute!(
          {
            owner: project.owner,
            repo: project.repo,
            composePath: project.composePath,
            currentVersion: containers[0]?.runningVersion ?? null,
            currentPins: pins,
          },
          toolCtx,
        )) as ComposeOutput;
        composeResults.set(key, result);
      } catch (err) {
        composeResults.set(key, {
          latestVersion: '',
          composeFound: false,
          pinComparison: [],
          breakingChanges: [],
          releasesBetween: [],
          error: String(err),
        });
      }
    }

    // Annotate each digest-pinned container with its compose check result
    const digestPinnedWithCompose = digestPinned.map((container) => {
      for (const [key, { containers }] of composeGroups) {
        if (containers.some((c) => c.name === container.name)) {
          const result = composeResults.get(key);
          return {
            ...container,
            composeOwner: key.split('/')[0],
            composeRepo: key.split('/')[1],
            composeCheck: result
              ? {
                  latestVersion: result.latestVersion,
                  composeFound: result.composeFound,
                  pinComparison: result.pinComparison,
                  breakingChanges: result.breakingChanges,
                  error: result.error,
                }
              : undefined,
          };
        }
      }
      // Not in any known compose project — no compose check available
      return { ...container };
    });

    return {
      needsUpdateWithChangelogs,
      digestPinnedWithCompose,
      upToDate,
      registryErrors,
      totalCount,
      checkedAt: new Date().toISOString(),
    };
  },
});

// ── Step 5: Classify updates ──────────────────────────────────────────────────
//
// Rules decide (src/utils/update-rules.ts): pre-release → skip; major or 0.x
// minor bump, database image, explicit breaking-change notes or the user's
// review list → reviewFirst; anything else → safe. Containers without an
// Unraid template can't be updated by Unraid, so they're skipped.
//
// The LLM only writes a one-sentence summary per changelog and may raise
// concerns, which moves a "safe" update to "reviewFirst". It cannot drop,
// rename or downgrade anything, and the report (sections, counts, headline)
// is built here in code. If the LLM call fails, the check still completes.

const llmSummarySchema = z.object({
  items: z.array(
    z.object({
      containerName: z.string(),
      changesSummary: z.string().describe('One concrete sentence, past tense, about what changed.'),
      concerns: z
        .array(z.string())
        .describe(
          'Only things the owner must DO before or right after updating (a migration, a config change, ' +
            'a removed setting they must replace). Empty for most updates.',
        ),
      notes: z
        .array(z.string())
        .describe('Worth knowing but needs no action (notable changes, removals that may not affect them). Usually empty.'),
    }),
  ),
});

type LlmSummary = z.infer<typeof llmSummarySchema>['items'][number];

async function summarizeChangelogs(
  mastraInstance: Mastra | undefined,
  items: Array<{
    containerName: string;
    currentVersion: string;
    latestVersion: string;
    githubRepo?: string;
    changelog: string;
    alreadyCheckedInCode?: string;
  }>,
): Promise<Map<string, LlmSummary>> {
  const out = new Map<string, LlmSummary>();
  if (items.length === 0 || !mastraInstance) return out;

  const agent = mastraInstance.getAgent('dockerClassifierAgent');
  const prompt = [
    'Summarise these container updates for a homelab owner.',
    'Context: every app runs in Docker on Unraid, and the update replaces the container image.',
    'Ignore install instructions in the notes (how to update inside a container, update branches,',
    'non-Docker installs): they never apply here.',
    'For each container:',
    '- changesSummary: one sentence on what changed between currentVersion and latestVersion.',
    '- concerns: ONLY things the owner must do before or right after updating (a database migration,',
    '  a config change, a removed setting they must replace, a known regression). Most updates have none.',
    '- notes: anything else worth knowing. Usually empty.',
    'Requirements of optional backends ("needs PostgreSQL 15+ if you use PostgreSQL") are notes, not',
    'concerns: these apps use their built-in database (usually SQLite) unless the notes say otherwise.',
    'Database migrations the app runs by itself on start are not concerns either.',
    'Do not raise concerns about anything listed in alreadyCheckedInCode; that is handled separately.',
    'Return exactly one item per container, using the containerName given.',
    '',
    JSON.stringify(items, null, 2),
  ].join('\n');

  try {
    const response = await agent.generate(prompt, {
      structuredOutput: { schema: llmSummarySchema },
      modelSettings: { timeout: SUMMARY_TIMEOUT },
    });
    const names = new Set(items.map((i) => i.containerName));
    for (const item of response.object?.items ?? []) {
      // Ignore anything the model invented.
      if (names.has(item.containerName)) out.set(item.containerName, item);
    }
    await recordLlmSuccess(CHEAP_MODEL);
  } catch (err) {
    console.error('[docker-update-cycle-workflow] changelog summaries failed; continuing without them:', err);
    await recordLlmFailure(CHEAP_MODEL, err);
  }
  return out;
}

function fallbackSummary(c: { githubRepo?: string; changelogError?: string }): string {
  if (c.githubRepo) return `No summary available; see https://github.com/${c.githubRepo}/releases.`;
  return c.changelogError ? `No changelog found (${c.changelogError}).` : 'No changelog found.';
}

const classifyUpdatesStep = createStep({
  id: 'classify-updates',
  description:
    'Rule-based classification into safe / reviewFirst / skip, with LLM-written changelog ' +
    'summaries that can only escalate safe → reviewFirst. Builds the full report in code.',
  inputSchema: z.object({
    needsUpdateWithChangelogs: z.array(containerWithChangelogSchema),
    digestPinnedWithCompose: z.array(digestPinnedWithComposeSchema),
    upToDate: z.array(z.string()),
    registryErrors: z.array(
      z.object({ containerName: z.string(), image: z.string(), error: z.string() }),
    ),
    totalCount: z.number(),
    checkedAt: z.string(),
  }),
  outputSchema: dockerReportSchema,
  execute: async ({ inputData, mastra: mastraInstance, getStepResultAsync }) => {
    const { needsUpdateWithChangelogs, digestPinnedWithCompose, upToDate, registryErrors, totalCount, checkedAt } =
      inputData;
    const leftToYou = (await getStepResultAsync(checkRegistryStep))?.leftToYou ?? [];
    const reviewAlways = reviewAlwaysFromEnv();

    const report: DockerReport = {
      summary: {
        checkedAt,
        totalContainers: totalCount,
        upToDate: upToDate.length,
        updatesAvailable: 0,
        composePinsToReview: 0,
        registryErrors: registryErrors.length,
        headline: '',
      },
      safeToUpdate: [],
      reviewFirst: [],
      skip: [],
      composePinUpdates: [],
      registryErrors: registryErrors.map((e) => ({ containerName: e.containerName, error: e.error })),
      upToDate,
      leftToYou,
    };

    // ── 1. Rules ──
    const rebuildDays = rebuildDaysFromEnv();
    const now = new Date();
    const decided = needsUpdateWithChangelogs.map((c) => {
      // What will be installed: the new image's own version label beats
      // GitHub's latest release (which can run ahead of, or behind, the image).
      const target = c.remoteVersion ?? c.latestVersion ?? null;
      const currentVersion = normalizeVersion(c.runningVersion) ?? 'unknown';
      const latestVersion = normalizeVersion(target) ?? c.tag;
      // Same app version, new image: a base-image / packaging rebuild.
      const rebuild = compareVersions(c.runningVersion, target) === 0;
      // Only the release notes for what is actually being installed.
      const changelog =
        rebuild || !c.changelog
          ? undefined
          : changelogBetween(c.changelog, c.runningVersion, target, isPrerelease(c.tag)) || undefined;
      const cls = classifyUpdate({
        containerName: c.name,
        image: c.image,
        tag: c.tag,
        currentVersion: c.runningVersion,
        latestVersion: target,
        changelog,
        reviewAlways,
      });
      // Rebuild-only updates wait for a rebuild day (default Sunday).
      if (cls.bucket !== 'skip' && rebuild && !rebuildDays.includes(now.getDay())) {
        return {
          c,
          currentVersion,
          latestVersion,
          cls: {
            bucket: 'skip' as const,
            reasons: [`Rebuild only (app version unchanged); rebuilds are applied on ${describeDays(rebuildDays)}.`],
          },
          rebuild,
          changelog,
        };
      }
      return { c, currentVersion, latestVersion, cls, rebuild, changelog };
    });

    // ── 1b. App checks: judge the update against this setup via the app's own API ──
    const appChecks = new Map(
      await Promise.all(
        decided
          .filter((d) => d.cls.bucket !== 'skip')
          .map(async (d) => [d.c.name, await runAppChecks(d.c.image, d.changelog)] as const),
      ),
    );

    // ── 2. LLM summaries (optional) ──
    const summaries = await summarizeChangelogs(
      mastraInstance,
      decided
        .filter((d) => d.cls.bucket !== 'skip' && d.changelog)
        .map((d) => ({
          containerName: d.c.name,
          currentVersion: d.currentVersion,
          latestVersion: d.latestVersion,
          githubRepo: d.c.githubRepo,
          changelog: d.changelog!,
          alreadyCheckedInCode: appCheckCovers(d.c.image) ?? undefined,
        })),
    );

    // ── 3. Merge ──
    for (const { c, currentVersion, latestVersion, cls, rebuild, changelog } of decided) {
      const llm = summaries.get(c.name);
      const app = appChecks.get(c.name) ?? { reasons: [], notes: [] };
      const info = [...app.notes, ...(llm?.notes ?? [])];
      const item = {
        containerName: c.name,
        currentVersion,
        latestVersion,
        changesSummary:
          llm?.changesSummary ??
          (rebuild
            ? `Image rebuilt; the app stays at ${currentVersion}.`
            : c.changelog && !changelog
              ? `No release notes found for ${currentVersion} → ${latestVersion}` +
                (c.githubRepo ? `; see https://github.com/${c.githubRepo}/releases.` : '.')
              : fallbackSummary(c)),
        githubRepo: c.githubRepo,
        ...(info.length > 0 ? { info } : {}),
      };

      const concerns = llm?.concerns ?? [];
      updateLog('check.decision', {
        container: c.name,
        current: currentVersion,
        target: latestVersion,
        bucket:
          cls.bucket === 'skip'
            ? 'skip'
            : cls.bucket === 'reviewFirst' || app.reasons.length > 0 || concerns.length > 0
              ? 'review'
              : 'safe',
        why: [...cls.reasons, ...app.reasons, ...concerns].join(' | ').slice(0, 300),
      });
      if (cls.bucket === 'skip') {
        report.skip.push({ containerName: c.name, latestVersion, reason: cls.reasons.join(' ') });
      } else if (cls.bucket === 'reviewFirst' || app.reasons.length > 0 || concerns.length > 0) {
        const warnings = [...(cls.bucket === 'reviewFirst' ? cls.reasons : []), ...app.reasons, ...concerns];
        report.reviewFirst.push({ ...item, warnings });
      } else {
        report.safeToUpdate.push({ ...item, notes: cls.reasons.join(' ') });
      }
    }

    // ── 4. Compose pins, straight from the upstream compose comparison ──
    for (const pinned of digestPinnedWithCompose) {
      const parentProject =
        pinned.composeOwner && pinned.composeRepo ? `${pinned.composeOwner}/${pinned.composeRepo}` : 'unknown';
      const check = pinned.composeCheck;
      const service = pinned.name.split('_').pop() ?? pinned.name;
      const pin =
        check?.pinComparison.find((p) => p.yourDigest === pinned.digestPin) ??
        check?.pinComparison.find((p) => p.service === service);
      const breaking = check?.breakingChanges ?? [];
      report.composePinUpdates.push({
        containerName: pinned.name,
        serviceName: pin?.service ?? service,
        parentProject,
        imageChanged: pin?.imageChanged ?? false,
        digestChanged: pin?.digestChanged ?? false,
        currentImage: `${pinned.image}:${pinned.tag}`,
        newImage: pin?.imageChanged ? pin.upstreamImage : undefined,
        notes: check?.error
          ? `Upstream compose check failed: ${check.error}`
          : pin
            ? `${pin.summary}${breaking.length ? ` Release notes flag: ${breaking.slice(0, 2).join(' / ')}` : ''}`
            : 'Digest-pinned; no matching service in the upstream compose file.',
        hasMigrationDocs: breaking.length > 0,
      });
    }

    // ── 5. Counts and headline ──
    report.summary.updatesAvailable = report.safeToUpdate.length + report.reviewFirst.length;
    report.summary.composePinsToReview = report.composePinUpdates.filter((c) => c.imageChanged || c.digestChanged).length;
    report.summary.headline = headline({
      total: totalCount,
      safe: report.safeToUpdate.length,
      reviewFirst: report.reviewFirst.length,
      skip: report.skip.length,
      errors: registryErrors.length,
    });

    return report;
  },
});

// ── Auto-apply safe updates step ──────────────────────────────────────────────
//
// Deterministic: if the classification produced any safeToUpdate containers,
// kick off dockerApplyUpdatesWorkflow automatically. This removes the
// dependency on the LLM agent reliably calling the apply workflow — which it
// fails to do when reviewFirst containers are also present.
//
// Fire-and-forget: the apply workflow adds its results to the report's Discord
// message once preflight → apply → verify completes.

const autoApplySafeUpdatesStep = createStep({
  id: 'auto-apply-safe-updates',
  description:
    'If safeToUpdate is non-empty, fires off dockerApplyUpdatesWorkflow for those ' +
    'containers (fire-and-forget). The apply workflow handles its own Discord notification. ' +
    'The check report is passed through unchanged.',
  inputSchema: dockerReportSchema,
  outputSchema: dockerReportSchema,
  execute: async ({ inputData, mastra: mastraInstance, getInitData }) => {
    const { autoApply = true } = (getInitData() ?? {}) as { autoApply?: boolean };
    if (autoApply && inputData.safeToUpdate.length > 0 && mastraInstance) {
      try {
        const workflow = mastraInstance.getWorkflow('dockerApplyUpdatesWorkflow');
        const run = await workflow.createRun();
        // Fire-and-forget — don't block the check workflow on apply + verify
        run.start({
          inputData: {
            containers: inputData.safeToUpdate.map(c => ({ containerName: c.containerName })),
            dryRun: false,
            reportMessageId: inputData.discordMessageId,
          },
        }).catch(err => {
          console.error('[docker-update-cycle-workflow] auto-apply failed:', err);
        });
      } catch (err) {
        console.error('[docker-update-cycle-workflow] could not start auto-apply:', err);
      }
    }
    return inputData;
  },
});

// ── Discord notification step ────────────────────────────────────────────────

const notifyDiscordStep = createStep({
  id: 'notify-discord',
  description:
    'Posts the update report to Discord (runs before auto-apply so the apply results can be added to the ' +
    'same message). A Discord failure is logged and never blocks the updates.',
  inputSchema: dockerReportSchema,
  outputSchema: dockerReportSchema,
  execute: async ({ inputData, getInitData }) => {
    const { notify = 'always' } = (getInitData() ?? {}) as { notify?: NotifyMode | 'never' };
    updateLog('check.done', {
      headline: inputData.summary.headline,
      safe: inputData.safeToUpdate.map((c) => c.containerName),
      review: inputData.reviewFirst.map((c) => c.containerName),
      skip: inputData.skip.map((c) => c.containerName),
      registryErrors: inputData.registryErrors.map((e) => `${e.containerName}: ${e.error}`),
      leftToYou: inputData.leftToYou ?? [],
      ...Object.fromEntries(Object.entries(takeRegistryStats()).map(([host, v]) => [`registry ${host}`, v])),
    });
    if (notify === 'never') return inputData;
    try {
      const id = await notifyUpdateReport(inputData, notify);
      updateLog('check.posted', { discordMessage: id ?? 'none (nothing new)' });
      return id ? { ...inputData, discordMessageId: id } : inputData;
    } catch (err) {
      console.error('[docker-update-cycle-workflow] posting the report to Discord failed:', err);
      return inputData;
    }
  },
});

// ── Workflow ──────────────────────────────────────────────────────────────────

export const dockerUpdateCycleWorkflow = createWorkflow({
  id: 'docker-update-cycle-workflow',
  description:
    'Docker update checker. Lists containers, checks registries, fetches changelogs, ' +
    'classifies each update with fixed rules (an LLM only summarises changelogs and can flag ' +
    'concerns), auto-applies safe updates unless autoApply is false, and posts the report.',
  inputSchema: z.object({
    stateFilter: z
      .enum(['running', 'exited', 'all'])
      .optional()
      .describe('Filter containers by state. Defaults to "all".'),
    autoApply: z
      .boolean()
      .optional()
      .describe('Start dockerApplyUpdatesWorkflow for safe updates. Defaults to true; pass false for a report-only check.'),
    notify: z
      .enum(['always', 'actionable', 'never'])
      .optional()
      .describe(
        '"always" (default) posts every report; "actionable" posts only when there is something new to do; ' +
          '"never" posts nothing (chat checks, where the agent replies itself).',
      ),
  }),
  outputSchema: dockerReportSchema,
})
  .then(listContainersStep)
  .then(checkRegistryStep)
  .then(mergeAndSplitStep)
  .then(resolveRunningVersionsStep)
  .then(fetchChangelogsStep)
  .then(classifyUpdatesStep)
  .then(notifyDiscordStep)
  .then(autoApplySafeUpdatesStep)
  .commit();
