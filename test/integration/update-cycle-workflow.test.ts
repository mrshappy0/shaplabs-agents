/**
 * dockerUpdateCycleWorkflow end to end with HTTP mocked and the LLM stubbed.
 *
 * The point: which bucket a container lands in is decided by rules, the
 * report always covers every container, and the LLM can only add summaries or
 * escalate safe → reviewFirst. It can't drop, invent or downgrade anything.
 */
import { Mastra } from '@mastra/core/mastra';
import { readFileSync, rmSync } from 'node:fs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { dockerClassifierAgent } from '../../src/mastra/agents/docker-classifier-agent';
import { APPLY_TIMING, dockerApplyUpdatesWorkflow } from '../../src/mastra/workflows/docker-apply-updates-workflow';
import { dockerUpdateCycleWorkflow, type DockerReport } from '../../src/mastra/workflows/docker-update-cycle-workflow';
import { updateLogPath } from '../../src/utils/update-log';
import { json, mockFetch, registryRoutes, unraidContainersResponse } from '../helpers/fetch-mock';

const UNRAID = process.env.UNRAID_API_URL!;

const release = (tag: string, body: string) => ({
  tag_name: tag,
  name: tag,
  published_at: '2026-11-30T00:00:00Z',
  prerelease: false,
  draft: false,
  body,
  html_url: `https://github.com/x/y/releases/${tag}`,
});

function routes() {
  return [
    {
      match: UNRAID,
      respond: () =>
        unraidContainersResponse([
          {
            id: 'r1',
            name: 'radarr',
            image: 'ghcr.io/hotio/radarr:latest',
            imageId: 'sha256:old',
            labels: { 'org.opencontainers.image.version': '5.2.6', 'org.opencontainers.image.source': 'https://github.com/Radarr/Radarr' },
          },
          {
            id: 's1',
            name: 'sonarr',
            image: 'ghcr.io/hotio/sonarr:latest',
            imageId: 'sha256:old',
            labels: { 'org.opencontainers.image.version': '4.0.1', 'org.opencontainers.image.source': 'https://github.com/Sonarr/Sonarr' },
          },
          {
            id: 'm1',
            name: 'mariadb',
            image: 'ghcr.io/linuxserver/mariadb:latest',
            imageId: 'sha256:old',
            labels: { build_version: 'Linuxserver.io version:- 11.4.5-r0-ls180 Build-date:- 2026' },
          },
          { id: 'x1', name: 'mastra', image: 'ghcr.io/o0atomos0o/mastra-app:latest', imageId: 'sha256:old', templatePath: null },
          {
            // A compose stack: an old Unraid template with the same name doesn't make it Unraid's.
            id: 'v1',
            name: 'immich_server_vault',
            image: 'ghcr.io/immich-app/immich-server:v3.4.2',
            imageId: 'sha256:old',
            labels: { 'com.docker.compose.project': 'immich-vault' },
          },
          { id: 'j1', name: 'jellyfin', image: 'ghcr.io/linuxserver/jellyfin:latest', imageId: 'sha256:new' },
        ]),
    },
    ...registryRoutes('sha256:new'),
    { match: 'https://api.github.com/repos/Radarr/Radarr/releases', respond: () => json([release('v5.2.7', '- Fixed a crash')]) },
    { match: 'https://api.github.com/repos/Sonarr/Sonarr/releases', respond: () => json([release('v5.0.0', '- New UI')]) },
    { match: 'https://api.github.com/search/repositories', respond: () => json({ items: [] }) },
    { method: 'POST', match: 'https://discord.com/api/v10/channels/test-channel/messages', respond: () => json({ id: 'm', channel_id: 'test-channel' }) },
  ];
}

async function runCheck() {
  const mastra = new Mastra({
    workflows: { dockerUpdateCycleWorkflow, dockerApplyUpdatesWorkflow },
    agents: { dockerClassifierAgent },
  });
  const run = await mastra.getWorkflow('dockerUpdateCycleWorkflow').createRun();
  const result = await run.start({ inputData: { stateFilter: 'all', autoApply: false } });
  expect(result.status).toBe('success');
  return (result as { result: DockerReport }).result;
}

const names = (xs: { containerName: string }[]) => xs.map((x) => x.containerName).sort();

describe('dockerUpdateCycleWorkflow classification', () => {
  it('decides buckets by rules and covers every container', async () => {
    const generate = vi.spyOn(dockerClassifierAgent, 'generate').mockResolvedValue({
      object: {
        items: [
          { containerName: 'radarr', changesSummary: 'Fixed a crash.', concerns: [] },
          { containerName: 'sonarr', changesSummary: 'Shipped a new UI.', concerns: [] },
          { containerName: 'ghost', changesSummary: 'Invented.', concerns: ['made up'] },
        ],
      },
    } as never);

    const calls = mockFetch(routes());
    const report = await runCheck();

    expect(names(report.safeToUpdate)).toEqual(['radarr']);
    expect(names(report.reviewFirst)).toEqual(['mariadb', 'sonarr']);
    expect(report.skip).toEqual([]);
    expect(report.upToDate).toEqual(['jellyfin']);
    // Compose stacks and template-less containers are the owner's: never sent to a registry.
    expect(report.leftToYou).toEqual(['immich_server_vault', 'mastra']);
    expect(calls.filter((c) => /mastra-app|immich-server/.test(c.url))).toEqual([]);

    const sonarr = report.reviewFirst.find((c) => c.containerName === 'sonarr')!;
    expect(sonarr).toMatchObject({ currentVersion: '4.0.1', latestVersion: '5.0.0', changesSummary: 'Shipped a new UI.' });
    expect(sonarr.warnings[0]).toContain('Major version bump 4 → 5');
    expect(report.reviewFirst.find((c) => c.containerName === 'mariadb')!.warnings[0]).toContain('Database');

    expect(report.summary).toMatchObject({ totalContainers: 4, updatesAvailable: 3, upToDate: 1, registryErrors: 0 });
    expect(report.summary.headline).toBe('Checked 4/4: 1 safe update, 2 to review.');

    // Only containers with changelogs that aren't skipped go to the LLM, in one call.
    expect(generate).toHaveBeenCalledTimes(1);
    const prompt = String(generate.mock.calls[0][0]);
    expect(prompt).toContain('"radarr"');
    expect(prompt).not.toContain('"mastra"');
  });

  it('writes the run to the update log: start, one decision per update, and the result', async () => {
    mockFetch(routes());
    vi.spyOn(dockerClassifierAgent, 'generate').mockResolvedValue({ object: { items: [] } } as never);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const logFile = updateLogPath();
    rmSync(logFile, { force: true });

    await runCheck();

    const events = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.map((e) => e.event)).toEqual([
      'check.start',
      'check.decision',
      'check.decision',
      'check.decision',
      'check.done',
      'check.posted',
    ]);
    expect(events.find((e) => e.container === 'radarr')).toMatchObject({ bucket: 'safe', current: '5.2.6', target: '5.2.7' });
    const done = events.find((e) => e.event === 'check.done')!;
    expect(done).toMatchObject({ safe: ['radarr'], skip: [], leftToYou: ['immich_server_vault', 'mastra'] });
    expect(done['registry ghcr.io']).toMatch(/^\d+ requests$/);
  });

  it('lets an LLM concern escalate safe → reviewFirst', async () => {
    mockFetch(routes());
    vi.spyOn(dockerClassifierAgent, 'generate').mockResolvedValue({
      object: { items: [{ containerName: 'radarr', changesSummary: 'Moved config.', concerns: ['v5.2.7 moves the config directory'] }] },
    } as never);

    const report = await runCheck();

    expect(names(report.safeToUpdate)).toEqual([]);
    const radarr = report.reviewFirst.find((c) => c.containerName === 'radarr')!;
    expect(radarr.warnings).toEqual(['v5.2.7 moves the config directory']);
  });

  it('still produces the full report when the LLM call fails', async () => {
    mockFetch(routes());
    vi.spyOn(dockerClassifierAgent, 'generate').mockRejectedValue(new Error('OpenAI 401'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const report = await runCheck();

    expect(names(report.safeToUpdate)).toEqual(['radarr']);
    expect(names(report.reviewFirst)).toEqual(['mariadb', 'sonarr']);
    expect(report.safeToUpdate[0].changesSummary).toContain('https://github.com/Radarr/Radarr/releases');
  });
});

/**
 * The 2026-12-02 queue on Tower, as it really was:
 *   radarr   7.0.3.10918 → image rebuilt at the same version; GitHub's newest release is a 7.1 pre-release.
 *   sonarr   4.0.19.2990 → 4.0.20.3014; GitHub's newest releases are all v5 pre-releases.
 *   prowlarr 3.0.2.5780 → image has no version label; GitHub has 3.1.0 stable (and an older beta).
 */
describe('dockerUpdateCycleWorkflow: what is actually being installed', () => {
  const pre = (tag: string, body: string) => ({ ...release(tag, body), prerelease: true });

  function queueRoutes() {
    const imageVersion: Record<string, string | undefined> = {
      'hotio/radarr': '7.0.3.10918',
      'hotio/sonarr': '4.0.20.3014',
    };
    return [
      {
        match: UNRAID,
        respond: () =>
          unraidContainersResponse([
            {
              id: 'r1',
              name: 'radarr',
              image: 'ghcr.io/hotio/radarr:latest',
              imageId: 'sha256:old',
              labels: { 'org.opencontainers.image.version': '7.0.3.10918', 'org.opencontainers.image.source': 'https://github.com/Radarr/Radarr' },
            },
            {
              id: 's1',
              name: 'sonarr',
              image: 'ghcr.io/hotio/sonarr:latest',
              imageId: 'sha256:old',
              labels: { 'org.opencontainers.image.version': '4.0.19.2990', 'org.opencontainers.image.source': 'https://github.com/Sonarr/Sonarr' },
            },
            {
              id: 'p1',
              name: 'prowlarr',
              image: 'ghcr.io/bitlessbyte/prowlarr:latest',
              imageId: 'sha256:old',
              labels: { 'org.opencontainers.image.version': '3.0.2.5780', 'org.opencontainers.image.source': 'https://github.com/Prowlarr/Prowlarr' },
            },
          ]),
      },
      ...registryRoutes('sha256:new'),
      {
        match: /\/v2\/.+\/blobs\//,
        respond: (call: { url: string }) => {
          const repo = Object.keys(imageVersion).find((r) => call.url.includes(`/v2/${r}/`));
          const v = repo ? imageVersion[repo] : undefined;
          return json({ config: { Labels: v ? { 'org.opencontainers.image.version': v } : {} } });
        },
      },
      {
        match: 'https://api.github.com/repos/Radarr/Radarr/releases',
        respond: () =>
          json([pre('v7.1.0.10948', '- BREAKING: new database layout'), release('v7.0.3.10918', '- Fixed a crash')]),
      },
      {
        match: 'https://api.github.com/repos/Sonarr/Sonarr/releases',
        respond: () => json([pre('v5.0.0.3041', '- BREAKING: .NET 8, migration required'), pre('v5.0.0.2997', '- v5 beta')]),
      },
      {
        match: 'https://api.github.com/repos/Prowlarr/Prowlarr/releases',
        respond: () =>
          json([
            release('v3.1.0.5799', '- New indexers'),
            release('v3.0.2.5780', '- Older fix'),
            pre('v3.0.0.5737', '- BREAKING: old beta'),
          ]),
      },
      { match: 'https://api.github.com/search/repositories', respond: () => json({ items: [] }) },
      { method: 'POST', match: /discord\.com/, respond: () => json({ id: 'm' }) },
    ];
  }

  it('reports the image version, ignores pre-release notes, and calls a same-version rebuild a rebuild', async () => {
    vi.stubEnv('DOCKER_REBUILD_DAYS', 'daily');
    mockFetch(queueRoutes());
    const generate = vi.spyOn(dockerClassifierAgent, 'generate').mockResolvedValue({
      object: { items: [{ containerName: 'prowlarr', changesSummary: 'Adds new indexers.', concerns: [] }] },
    } as never);

    const report = await runCheck();

    expect(names(report.reviewFirst)).toEqual([]);
    expect(names(report.safeToUpdate)).toEqual(['prowlarr', 'radarr', 'sonarr']);
    const byName = Object.fromEntries(report.safeToUpdate.map((c) => [c.containerName, c]));

    expect(byName.radarr).toMatchObject({
      currentVersion: '7.0.3.10918',
      latestVersion: '7.0.3.10918',
      changesSummary: 'Image rebuilt; the app stays at 7.0.3.10918.',
    });
    expect(byName.sonarr).toMatchObject({ currentVersion: '4.0.19.2990', latestVersion: '4.0.20.3014' });
    expect(byName.sonarr.changesSummary).toContain('No release notes found for 4.0.19.2990 → 4.0.20.3014');
    expect(byName.prowlarr).toMatchObject({ latestVersion: '3.1.0.5799', changesSummary: 'Adds new indexers.' });

    // The LLM sees only prowlarr's 3.1.0 notes: no rebuilds, no pre-releases.
    expect(generate).toHaveBeenCalledTimes(1);
    const prompt = String(generate.mock.calls[0][0]);
    expect(prompt).toContain('New indexers');
    expect(prompt).not.toContain('Older fix');
    expect(prompt).not.toContain('BREAKING');
    expect(prompt).not.toContain('"radarr"');
    expect(prompt).not.toContain('"sonarr"');
  });
  it('holds rebuild-only updates until a rebuild day, and still applies real version changes', async () => {
    vi.stubEnv('DOCKER_REBUILD_DAYS', 'sun');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T18:00:00Z')); // a Wednesday
    mockFetch(queueRoutes());
    vi.spyOn(dockerClassifierAgent, 'generate').mockResolvedValue({ object: { items: [] } } as never);

    try {
      const report = await runCheck();
      expect(names(report.safeToUpdate)).toEqual(['prowlarr', 'sonarr']);
      expect(report.skip).toEqual([
        {
          containerName: 'radarr',
          latestVersion: '7.0.3.10918',
          reason: 'Rebuild only (app version unchanged); rebuilds are applied on Sundays.',
        },
      ]);

      vi.setSystemTime(new Date('2026-12-06T18:00:00Z')); // Sunday
      const sunday = await runCheck();
      expect(names(sunday.safeToUpdate)).toEqual(['prowlarr', 'radarr', 'sonarr']);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * The 2026-12-02 review prompts that should not have happened:
 *   jackett 0.25.72 → 0.25.77 removed indexers, none of them configured here.
 *   prowlarr's image put "latest-amd64" in its version label.
 */
describe('dockerUpdateCycleWorkflow: judging updates against this setup', () => {
  const JACKETT = 'http://jackett.test:9117';
  const jackettNotes =
    '## Changes:\n\n* a575eecbf0fced7360dd113f28336342f3ab759e periodical: removed. resolves #17022\n' +
    '* 9b6cc9d22ae0ed2cee7d1420078d563ff9cf80a4 sportshd: new cats';

  function setupRoutes(configured: string[]) {
    return [
      {
        match: UNRAID,
        respond: () =>
          unraidContainersResponse([
            {
              id: 'j1',
              name: 'jackett',
              image: 'ghcr.io/hotio/jackett:latest',
              imageId: 'sha256:old',
              labels: { 'org.opencontainers.image.version': '0.25.72', 'org.opencontainers.image.source': 'https://github.com/Jackett/Jackett' },
            },
            {
              id: 'p1',
              name: 'prowlarr',
              image: 'bitlessbyte/prowlarr:latest',
              imageId: 'sha256:old',
              labels: {
                'org.opencontainers.image.version': 'latest-amd64',
                build_version: 'Linuxserver.io version:- 8d8ce4ad-ls35 Build-date:- 2026-11-07',
                'org.opencontainers.image.source': 'https://github.com/Prowlarr/Prowlarr',
              },
            },
          ]),
      },
      ...registryRoutes('sha256:new'),
      { match: 'https://api.github.com/repos/Jackett/Jackett/releases', respond: () => json([release('v0.25.77', jackettNotes)]) },
      {
        match: 'https://api.github.com/repos/Prowlarr/Prowlarr/releases',
        respond: () =>
          json([release('v3.1.0.5799', '- New indexers\n- If you run Prowlarr in Docker, update the container image instead.')]),
      },
      {
        match: `${JACKETT}/api/v2.0/indexers/all/results/torznab/api`,
        respond: () =>
          new Response(
            `<indexers>${configured.map((id) => `<indexer id="${id}" configured="true"><title>${id}</title></indexer>`).join('')}</indexers>`,
          ),
      },
      { match: 'https://api.github.com/search/repositories', respond: () => json({ items: [] }) },
      { method: 'POST', match: /discord\.com/, respond: () => json({ id: 'm' }) },
    ];
  }

  function stubLlm() {
    return vi.spyOn(dockerClassifierAgent, 'generate').mockResolvedValue({
      object: {
        items: [
          { containerName: 'jackett', changesSummary: 'Removed periodical, new sportshd categories.', concerns: [], notes: [] },
          { containerName: 'prowlarr', changesSummary: 'Added new indexers.', concerns: [], notes: ['Adds several new indexers.'] },
        ],
      },
    } as never);
  }

  it('updates Jackett when none of the removed indexers are configured, and says so', async () => {
    vi.stubEnv('JACKETT_URL', JACKETT);
    vi.stubEnv('JACKETT_API_KEY', 'k');
    mockFetch(setupRoutes(['iptorrents', '1337x', 'yts']));
    const generate = stubLlm();

    const report = await runCheck();

    expect(names(report.reviewFirst)).toEqual([]);
    const jackett = report.safeToUpdate.find((c) => c.containerName === 'jackett')!;
    expect(jackett.info).toEqual(['Removed indexers (none of yours): periodical.']);
    // The LLM is told the indexer removals are handled in code, and that Docker install notes don't apply.
    const prompt = String(generate.mock.calls[0][0]);
    expect(prompt).toContain('removed indexers (checked against the configured indexers in code)');
    expect(prompt).toContain('Ignore install instructions');
  });

  it('asks for review when a removed indexer is one you use', async () => {
    vi.stubEnv('JACKETT_URL', JACKETT);
    vi.stubEnv('JACKETT_API_KEY', 'k');
    mockFetch(setupRoutes(['periodical', 'yts']));
    stubLlm();

    const report = await runCheck();

    const jackett = report.reviewFirst.find((c) => c.containerName === 'jackett')!;
    expect(jackett.warnings).toEqual(['Removes indexers you use: periodical. Find replacements before updating.']);
  });

  it('asks for review when it cannot check which indexers you use', async () => {
    vi.stubEnv('JACKETT_URL', '');
    vi.stubEnv('JACKETT_API_KEY', '');
    mockFetch(setupRoutes([]));
    stubLlm();

    const report = await runCheck();

    expect(report.reviewFirst.find((c) => c.containerName === 'jackett')!.warnings[0]).toContain('not set');
  });

  it('treats a non-version label as unknown and shows LLM notes as info, not warnings', async () => {
    vi.stubEnv('JACKETT_URL', JACKETT);
    vi.stubEnv('JACKETT_API_KEY', 'k');
    mockFetch(setupRoutes([]));
    stubLlm();

    const report = await runCheck();

    const prowlarr = report.safeToUpdate.find((c) => c.containerName === 'prowlarr')!;
    expect(prowlarr).toMatchObject({ currentVersion: 'unknown', latestVersion: '3.1.0.5799', info: ['Adds several new indexers.'] });
  });
});

describe('dockerUpdateCycleWorkflow: one Discord message per run', () => {
  it('posts the report once, then adds the apply results to that same message', async () => {
    vi.stubEnv('DOCKER_REBUILD_DAYS', 'daily');
    const MSG = 'https://discord.com/api/v10/channels/test-channel/messages';
    const reportEmbed = { title: '🐳 Docker Update Check' };
    const calls = mockFetch([
      ...routes().filter((r) => !('method' in r && r.method === 'POST')),
      { method: 'POST', match: MSG, respond: () => json({ id: 'report-1', channel_id: 'test-channel' }) },
      { method: 'GET', match: `${MSG}/report-1`, respond: () => json({ id: 'report-1', embeds: [reportEmbed] }) },
      { method: 'PATCH', match: `${MSG}/report-1`, respond: () => json({ id: 'report-1' }) },
      // The apply's GraphQL mutation (dry-run is off for the cron); the container never swaps here.
    ]);
    vi.spyOn(dockerClassifierAgent, 'generate').mockResolvedValue({ object: { items: [] } } as never);
    const savedTiming = { ...APPLY_TIMING };
    onTestFinished(() => void Object.assign(APPLY_TIMING, savedTiming));
    APPLY_TIMING.pollIntervalMs = 1;
    APPLY_TIMING.inProgressTimeoutMs = 50;

    const mastra = new Mastra({
      workflows: { dockerUpdateCycleWorkflow, dockerApplyUpdatesWorkflow },
      agents: { dockerClassifierAgent },
    });
    const run = await mastra.getWorkflow('dockerUpdateCycleWorkflow').createRun();
    const result = await run.start({ inputData: { stateFilter: 'all', autoApply: true, notify: 'actionable' } });
    expect(result.status).toBe('success');
    expect((result as { result: DockerReport }).result.discordMessageId).toBe('report-1');

    // The apply runs in the background; wait for it to edit the message.
    await vi.waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true), { timeout: 5_000 });

    expect(calls.filter((c) => c.method === 'POST' && c.url === MSG)).toHaveLength(1);
    const patch = JSON.parse(calls.find((c) => c.method === 'PATCH')!.body!) as { embeds: { title: string }[] };
    expect(patch.embeds.map((e) => e.title)).toEqual(['🐳 Docker Update Check', '🐳 Docker Updates Applied']);
  });
});
