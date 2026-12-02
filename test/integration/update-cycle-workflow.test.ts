/**
 * dockerUpdateCycleWorkflow end to end with HTTP mocked and the LLM stubbed.
 *
 * The point: which bucket a container lands in is decided by rules, the
 * report always covers every container, and the LLM can only add summaries or
 * escalate safe → reviewFirst. It can't drop, invent or downgrade anything.
 */
import { Mastra } from '@mastra/core/mastra';
import { describe, expect, it, vi } from 'vitest';
import { dockerClassifierAgent } from '../../src/mastra/agents/docker-classifier-agent';
import { dockerApplyUpdatesWorkflow } from '../../src/mastra/workflows/docker-apply-updates-workflow';
import { dockerUpdateCycleWorkflow, type DockerReport } from '../../src/mastra/workflows/docker-update-cycle-workflow';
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
    mockFetch(routes());
    const generate = vi.spyOn(dockerClassifierAgent, 'generate').mockResolvedValue({
      object: {
        items: [
          { containerName: 'radarr', changesSummary: 'Fixed a crash.', concerns: [] },
          { containerName: 'sonarr', changesSummary: 'Shipped a new UI.', concerns: [] },
          { containerName: 'ghost', changesSummary: 'Invented.', concerns: ['made up'] },
        ],
      },
    } as never);

    const report = await runCheck();

    expect(names(report.safeToUpdate)).toEqual(['radarr']);
    expect(names(report.reviewFirst)).toEqual(['mariadb', 'sonarr']);
    expect(names(report.skip)).toEqual(['mastra']);
    expect(report.upToDate).toEqual(['jellyfin']);

    const sonarr = report.reviewFirst.find((c) => c.containerName === 'sonarr')!;
    expect(sonarr).toMatchObject({ currentVersion: '4.0.1', latestVersion: '5.0.0', changesSummary: 'Shipped a new UI.' });
    expect(sonarr.warnings[0]).toContain('Major version bump 4 → 5');
    expect(report.reviewFirst.find((c) => c.containerName === 'mariadb')!.warnings[0]).toContain('Database');
    expect(report.skip[0].reason).toContain('No Unraid template');

    expect(report.summary).toMatchObject({ totalContainers: 5, updatesAvailable: 3, upToDate: 1, registryErrors: 0 });
    expect(report.summary.headline).toBe('Checked 5/5: 1 safe update, 2 to review, 1 skipped.');

    // Only containers with changelogs that aren't skipped go to the LLM, in one call.
    expect(generate).toHaveBeenCalledTimes(1);
    const prompt = String(generate.mock.calls[0][0]);
    expect(prompt).toContain('"radarr"');
    expect(prompt).not.toContain('"mastra"');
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
});
