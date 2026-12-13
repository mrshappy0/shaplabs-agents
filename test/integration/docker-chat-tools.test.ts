/**
 * The chat agent's tools: a check from chat must never apply or post anything;
 * applying is a separate, explicit tool.
 */
import { Mastra } from '@mastra/core/mastra';
import { noopObserve } from '@mastra/core/tools';
import { describe, expect, it, vi } from 'vitest';
import { dockerClassifierAgent } from '../../src/mastra/agents/docker-classifier-agent';
import { dockerManagerAgent } from '../../src/mastra/agents/docker-manager-agent';
import { applyDockerUpdates, checkDockerUpdates } from '../../src/mastra/tools/docker-chat-tools';
import type { ApplyUpdatesReport } from '../../src/mastra/workflows/docker-apply-updates-workflow';
import { dockerApplyUpdatesWorkflow } from '../../src/mastra/workflows/docker-apply-updates-workflow';
import { dockerUpdateCycleWorkflow, type DockerReport } from '../../src/mastra/workflows/docker-update-cycle-workflow';
import { json, mockFetch, registryRoutes, unraidContainersResponse } from '../helpers/fetch-mock';

const UNRAID = process.env.UNRAID_API_URL!;

function setup() {
  const mastra = new Mastra({
    workflows: { dockerUpdateCycleWorkflow, dockerApplyUpdatesWorkflow },
    agents: { dockerClassifierAgent },
  });
  const calls = mockFetch([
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
        ]),
    },
    ...registryRoutes('sha256:new'),
    {
      match: 'https://api.github.com/repos/Radarr/Radarr/releases',
      respond: () =>
        json([{ tag_name: 'v5.2.7', name: 'v5.2.7', published_at: '2026-11-30T00:00:00Z', prerelease: false, draft: false, body: '- fix', html_url: 'u' }]),
    },
    { method: 'POST', match: /discord\.com/, respond: () => json({ id: 'm' }) },
  ]);
  vi.spyOn(dockerClassifierAgent, 'generate').mockResolvedValue({
    object: { items: [{ containerName: 'radarr', changesSummary: 'Fixed a bug.', concerns: [] }] },
  } as never);
  return { mastra, calls, ctx: { mastra, observe: noopObserve } };
}

const isMutation = (c: { url: string; body?: string }) => c.url === UNRAID && (c.body ?? '').includes('updateContainer');

describe('chat tools', () => {
  it('check-docker-updates reports a safe update without applying it or posting to Discord', async () => {
    const { calls, ctx } = setup();
    const startSpy = vi.spyOn(dockerApplyUpdatesWorkflow, 'createRun');

    const report = (await checkDockerUpdates.execute!({}, ctx as never)) as DockerReport;

    expect(report.safeToUpdate.map((c) => c.containerName)).toEqual(['radarr']);
    expect(report.safeToUpdate[0].changesSummary).toBe('Fixed a bug.');
    await new Promise((r) => setTimeout(r, 20)); // any fire-and-forget apply would have started by now
    expect(calls.filter(isMutation)).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes('discord.com'))).toHaveLength(0);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('apply-docker-updates applies exactly the named containers (dry run here)', async () => {
    const { calls, ctx } = setup();

    const report = (await applyDockerUpdates.execute!(
      { containerNames: ['radarr'], dryRun: true },
      ctx as never,
    )) as ApplyUpdatesReport;

    expect(report.dryRun).toBe(true);
    expect(report.succeeded.map((c) => c.containerName)).toEqual(['radarr']);
    expect(calls.filter(isMutation)).toHaveLength(0);
  });
});

describe('dockerManagerAgent wiring', () => {
  it('has the report-only check, the explicit apply tool and the alert tools, not the raw workflows', async () => {
    const tools = await dockerManagerAgent.listTools();
    expect(Object.keys(tools).sort()).toEqual([
      'addAgentHomeNote',
      'applyDockerUpdates',
      'checkDockerUpdates',
      'ignoreAgentAlerts',
      'learnedScheduleStatus',
      'listAgentAlerts',
      'queryHomeData',
      'removeAgentHomeNote',
      'stopIgnoringAgentAlerts',
    ]);
    const workflows = await dockerManagerAgent.listWorkflows();
    expect(Object.keys(workflows ?? {})).toEqual([]);
  });
});
