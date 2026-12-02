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
