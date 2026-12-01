/**
 * End-to-end run of dockerApplyUpdatesWorkflow in dry-run mode.
 *
 * Exercises the real Mastra workflow engine and every step (preflight →
 * apply → verify → notify) with Unraid, the registries and Discord mocked at
 * the fetch boundary. No LLM is involved in this workflow.
 */
import { describe, expect, it } from 'vitest';
import {
  dockerApplyUpdatesWorkflow,
  type ApplyUpdatesReport,
} from '../../src/mastra/workflows/docker-apply-updates-workflow';
import { json, mockFetch, registryRoutes, unraidContainersResponse } from '../helpers/fetch-mock';

const UNRAID = process.env.UNRAID_API_URL!;

describe('dockerApplyUpdatesWorkflow (dry run)', () => {
  it('confirms, dry-runs and reports updates without mutating anything', async () => {
    const calls = mockFetch([
      {
        match: UNRAID,
        respond: () =>
          unraidContainersResponse([
            { id: 'a1', name: 'radarr', image: 'lscr.io/linuxserver/radarr:latest', imageId: 'sha256:old' },
            { id: 'b2', name: 'sonarr', image: 'lscr.io/linuxserver/sonarr:latest', imageId: 'sha256:new' },
            { id: 'c3', name: 'immich_redis', image: 'valkey/valkey:9@sha256:pin', imageId: 'sha256:x' },
          ]),
      },
      ...registryRoutes('sha256:new'),
      {
        method: 'POST',
        match: 'https://discord.com/api/v10/channels/test-channel/messages',
        respond: () => json({ id: 'm1', channel_id: 'test-channel' }),
      },
    ]);

    const run = await dockerApplyUpdatesWorkflow.createRun();
    const result = await run.start({
      inputData: {
        containers: [
          { containerName: 'radarr' }, // update available → dry-run success
          { containerName: 'sonarr' }, // already current → skipped
          { containerName: 'immich_redis' }, // digest-pinned → skipped
          { containerName: 'ghost' }, // not on Unraid → skipped
        ],
        dryRun: true,
      },
    });

    expect(result.status).toBe('success');
    const report = (result as { result: ApplyUpdatesReport }).result;

    expect(report.dryRun).toBe(true);
    expect(report.succeeded.map((s) => s.containerName)).toEqual(['radarr']);
    expect(report.failed).toEqual([]);
    expect(report.skipped.map((s) => s.containerName).sort()).toEqual(['ghost', 'immich_redis', 'sonarr']);
    expect(report.summary).toMatchObject({ confirmed: 1, succeeded: 1, skipped: 3, verified: 1 });
    expect(report.summary.headline).toContain('[dry-run]');

    // Safety: no updateContainer mutation was ever sent to Unraid
    const unraidBodies = calls.filter((c) => c.url === UNRAID).map((c) => c.body ?? '');
    expect(unraidBodies.length).toBeGreaterThan(0);
    expect(unraidBodies.some((b) => b.includes('updateContainer'))).toBe(false);

    // The report was posted to the configured Discord channel with the bot token
    const discord = calls.filter((c) => c.url.startsWith('https://discord.com/'));
    expect(discord).toHaveLength(1);
    expect(discord[0].headers.authorization).toBe('Bot test-bot-token');
    expect(JSON.parse(discord[0].body!).embeds).toHaveLength(1);
  });

  it('skips everything when Unraid is unreachable rather than applying blind', async () => {
    mockFetch([
      { match: UNRAID, respond: () => new Response('down', { status: 502, statusText: 'Bad Gateway' }) },
      {
        method: 'POST',
        match: 'https://discord.com/api/v10/channels/test-channel/messages',
        respond: () => json({ id: 'm1', channel_id: 'test-channel' }),
      },
    ]);

    const run = await dockerApplyUpdatesWorkflow.createRun();
    const result = await run.start({ inputData: { containers: [{ containerName: 'radarr' }], dryRun: true } });

    expect(result.status).toBe('success');
    const report = (result as { result: ApplyUpdatesReport }).result;
    expect(report.succeeded).toEqual([]);
    expect(report.skipped[0].reason).toContain('Could not fetch live container list');
  });
});
