/**
 * dockerApplyUpdatesWorkflow with real (mocked) mutations.
 *
 * Models how Unraid actually behaves (see the notes in the workflow file):
 *   - updateContainer is synchronous and returns the recreated container,
 *   - long updates come back as a 504 from Unraid's nginx while the update continues,
 *   - the update script "succeeds" even when the pull failed, leaving the old image.
 * The workflow must judge success by the container's imageId, not by the HTTP response.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPLY_TIMING,
  dockerApplyUpdatesWorkflow,
  type ApplyUpdatesReport,
} from '../../src/mastra/workflows/docker-apply-updates-workflow';
import { readStore } from '../../src/autonomy/state';
import { json, mockFetch, registryRoutes, unraidContainersResponse, type FakeContainer, type RecordedCall } from '../helpers/fetch-mock';

const UNRAID = process.env.UNRAID_API_URL!;
const DISCORD = 'https://discord.com/api/v10/channels/test-channel/messages';

const isMutation = (c: RecordedCall) => c.url === UNRAID && (c.body ?? '').includes('updateContainer');

type MutationBehaviour = 'swap' | 'noop' | '504' | 'error';

/**
 * A tiny fake Unraid. `behaviour[name]` decides what updateContainer does:
 *   swap  – recreate the container on `sha256:new` and return it
 *   noop  – return 200 but leave the old image (pull failed / no template)
 *   504   – proxy timeout; the image swaps after `swapAfterPolls` list calls
 *   error – GraphQL error
 */
function fakeUnraid(containers: FakeContainer[], behaviour: Record<string, MutationBehaviour>, swapAfterPolls = 2) {
  const state = new Map(containers.map((c) => [c.name, { ...c }]));
  const swapCountdown = new Map<string, number>();

  const routes = [
    {
      match: (c: RecordedCall) => isMutation(c),
      respond: (c: RecordedCall) => {
        const { id } = JSON.parse(c.body!).variables as { id: string };
        const target = [...state.values()].find((x) => x.id === id);
        if (!target) return json({ errors: [{ message: `Container ${id} not found` }] });
        const b = behaviour[target.name];
        if (b === 'error') return json({ errors: [{ message: 'Failed to update container' }] });
        if (b === '504') {
          swapCountdown.set(target.name, swapAfterPolls);
          return new Response('<html>504 Gateway Time-out</html>', { status: 504 });
        }
        if (b === 'swap') {
          target.imageId = 'sha256:new';
          target.id = `${target.id}-recreated`;
        }
        return json({ data: { docker: { updateContainer: { id: target.id, imageId: target.imageId, state: 'RUNNING' } } } });
      },
    },
    {
      match: UNRAID,
      respond: () => {
        for (const [name, left] of swapCountdown) {
          if (left <= 1) {
            state.get(name)!.imageId = 'sha256:new';
            swapCountdown.delete(name);
          } else swapCountdown.set(name, left - 1);
        }
        return unraidContainersResponse([...state.values()]);
      },
    },
    ...registryRoutes('sha256:new'),
    { method: 'POST', match: DISCORD, respond: () => json({ id: 'm1', channel_id: 'test-channel' }) },
  ];
  return routes;
}

const run = async (names: string[]) => {
  const r = await dockerApplyUpdatesWorkflow.createRun();
  const result = await r.start({ inputData: { containers: names.map((containerName) => ({ containerName })), dryRun: false } });
  expect(result.status).toBe('success');
  return (result as { result: ApplyUpdatesReport }).result;
};

const saved = { ...APPLY_TIMING };
beforeEach(() => {
  APPLY_TIMING.pollIntervalMs = 1;
  APPLY_TIMING.inProgressTimeoutMs = 2_000;
});
afterEach(() => Object.assign(APPLY_TIMING, saved));

describe('dockerApplyUpdatesWorkflow (live mutations, mocked Unraid)', () => {
  it('counts an update as succeeded once the container runs the new image', async () => {
    const calls = mockFetch(
      fakeUnraid([{ id: 'a1', name: 'radarr', image: 'lscr.io/linuxserver/radarr:latest', imageId: 'sha256:old' }], {
        radarr: 'swap',
      }),
    );

    const report = await run(['radarr']);

    expect(report.succeeded.map((s) => s.containerName)).toEqual(['radarr']);
    expect(report.failed).toEqual([]);
    expect(report.verification).toEqual([
      expect.objectContaining({ containerName: 'radarr', verified: true, localDigest: 'sha256:new' }),
    ]);
    expect(report.summary).toMatchObject({ succeeded: 1, failed: 0, verified: 1, unverified: 0 });
    expect(calls.filter(isMutation)).toHaveLength(1);
    // Hands the updated container to the post-update watchdog.
    expect(readStore().watches.radarr).toMatchObject({ previousImageId: 'sha256:old', newImageId: 'sha256:new' });
  });

  it('does not watch a container that was stopped before its update (it stays stopped)', async () => {
    mockFetch(
      fakeUnraid([{ id: 'c1', name: 'code', image: 'lscr.io/linuxserver/code-server:latest', imageId: 'sha256:old', state: 'EXITED' }], {
        code: 'swap',
      }),
    );

    const report = await run(['code']);

    expect(report.succeeded.map((s) => s.containerName)).toEqual(['code']);
    expect(report.verification[0]).toMatchObject({ containerName: 'code', wasRunning: false });
    expect(readStore().watches.code).toBeUndefined();
  });

  it('reports a failure when Unraid "succeeds" but the image did not change', async () => {
    // The update_container script exits 0 when the pull fails; this used to be reported as a success.
    mockFetch(
      fakeUnraid([{ id: 'a1', name: 'jellyfin', image: 'lscr.io/linuxserver/jellyfin:latest', imageId: 'sha256:old' }], {
        jellyfin: 'noop',
      }),
    );

    const report = await run(['jellyfin']);

    expect(report.succeeded).toEqual([]);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0].message).toContain('still on the old image');
    expect(readStore().watches.jellyfin).toBeUndefined();
    expect(report.summary.headline).toContain('1 failed');
  });

  it('waits through a proxy 504 and confirms the update once the new image appears', async () => {
    // This used to be reported as a failure (and retried with bogus ids) while Unraid was still updating.
    const calls = mockFetch(
      fakeUnraid(
        [{ id: 'a1', name: 'ollama', image: 'ollama/ollama:latest', imageId: 'sha256:old' }],
        { ollama: '504' },
        3,
      ),
    );

    const report = await run(['ollama']);

    expect(report.succeeded.map((s) => s.containerName)).toEqual(['ollama']);
    expect(report.failed).toEqual([]);
    expect(calls.filter(isMutation)).toHaveLength(1);
  });

  it('reports "still updating" (not failed) when the new image never shows up in time', async () => {
    APPLY_TIMING.inProgressTimeoutMs = 20;
    mockFetch(
      fakeUnraid([{ id: 'a1', name: 'ollama', image: 'ollama/ollama:latest', imageId: 'sha256:old' }], { ollama: '504' }, 1e9),
    );

    const report = await run(['ollama']);

    expect(report.succeeded).toEqual([]);
    expect(report.failed).toEqual([]);
    expect(report.verification).toEqual([expect.objectContaining({ containerName: 'ollama', verified: false })]);
    expect(report.summary.headline).toContain('1 still updating');
  });

  it('applies serially: the next mutation only starts after the previous container is done', async () => {
    const calls = mockFetch(
      fakeUnraid(
        [
          { id: 'a1', name: 'ollama', image: 'ollama/ollama:latest', imageId: 'sha256:old' },
          { id: 'b2', name: 'radarr', image: 'lscr.io/linuxserver/radarr:latest', imageId: 'sha256:old' },
        ],
        { ollama: '504', radarr: 'swap' },
        3,
      ),
    );

    const report = await run(['ollama', 'radarr']);

    expect(report.succeeded.map((s) => s.containerName)).toEqual(['ollama', 'radarr']);
    // Between the two mutations we must have polled until ollama showed its new image.
    const idx = calls.map((c, i) => (isMutation(c) ? i : -1)).filter((i) => i >= 0);
    expect(idx).toHaveLength(2);
    const pollsBetween = calls.slice(idx[0] + 1, idx[1]).filter((c) => c.url === UNRAID);
    expect(pollsBetween.length).toBeGreaterThanOrEqual(3);
  });

  it('reports a rejected mutation as failed without retrying', async () => {
    const calls = mockFetch(
      fakeUnraid([{ id: 'a1', name: 'radarr', image: 'lscr.io/linuxserver/radarr:latest', imageId: 'sha256:old' }], {
        radarr: 'error',
      }),
    );

    const report = await run(['radarr']);

    expect(report.failed).toEqual([expect.objectContaining({ containerName: 'radarr', error: 'Failed to update container' })]);
    expect(calls.filter(isMutation)).toHaveLength(1);
  });

  it('never sends a mutation for containers without an Unraid template (compose stacks, the bot itself)', async () => {
    const calls = mockFetch(
      fakeUnraid(
        [{ id: 'm1', name: 'mastra', image: 'o0atomos0o/mastra-app:latest', imageId: 'sha256:old', templatePath: null }],
        { mastra: 'swap' },
      ),
    );

    const report = await run(['mastra']);

    expect(report.succeeded).toEqual([]);
    expect(report.skipped).toEqual([expect.objectContaining({ containerName: 'mastra' })]);
    expect(report.skipped[0].reason).toMatch(/no Unraid template/i);
    expect(calls.filter(isMutation)).toHaveLength(0);
  });

  it('never sends a mutation for a compose container, even when an old Unraid template has its name', async () => {
    // tailnet-terraform-state: Unraid "finished" twice and nothing changed.
    const calls = mockFetch(
      fakeUnraid(
        [
          {
            id: 't1',
            name: 'tailnet-terraform-state',
            image: 'postgres:17.12-alpine',
            imageId: 'sha256:old',
            labels: { 'com.docker.compose.project': 'tfstate', 'com.docker.compose.project.config_files': '/mnt/user/appdata/tfstate-postgres/compose/docker-compose.yml' },
          },
        ],
        { 'tailnet-terraform-state': 'noop' },
      ),
    );

    const report = await run(['tailnet-terraform-state']);

    expect(report.failed).toEqual([]);
    expect(report.skipped[0].reason).toBe(
      'Part of the "tfstate" compose stack (/mnt/user/appdata/tfstate-postgres/compose/docker-compose.yml), so Unraid can\'t update it; update it with docker compose there.',
    );
    expect(calls.filter(isMutation)).toHaveLength(0);
  });

  it('never updates the same container twice when two runs overlap', async () => {
    // e.g. the daily auto-apply and an Apply button click at the same time.
    const calls = mockFetch(
      fakeUnraid([{ id: 'a1', name: 'ollama', image: 'ollama/ollama:latest', imageId: 'sha256:old' }], { ollama: '504' }, 5),
    );

    const [a, b] = await Promise.all([run(['ollama']), run(['ollama'])]);

    expect(calls.filter(isMutation)).toHaveLength(1);
    const reports = [a, b];
    expect(reports.filter((r) => r.succeeded.length === 1)).toHaveLength(1);
    const other = reports.find((r) => r.succeeded.length === 0)!;
    expect(other.skipped.map((s) => s.reason).join(' ')).toContain('Already being updated');
    expect(other.summary.requested).toBe(1);
  });
});

describe('dockerApplyUpdatesWorkflow: apps in use', () => {
  const JELLYFIN = 'http://jellyfin.test:8096';
  const jellyfin = { id: 'j1', name: 'jellyfin', image: 'lscr.io/linuxserver/jellyfin:latest', imageId: 'sha256:old' };
  const sessions = (playing: number) => ({
    match: `${JELLYFIN}/Sessions`,
    respond: () => json([...Array(playing).fill({ NowPlayingItem: { Name: 'A film' } }), { DeviceName: 'idle tv' }]),
  });

  it('does not restart Jellyfin while someone is watching', async () => {
    vi.stubEnv('JELLYFIN_URL', JELLYFIN);
    vi.stubEnv('JELLYFIN_API_KEY', 'k');
    const calls = mockFetch([sessions(2), ...fakeUnraid([jellyfin], { jellyfin: 'swap' })]);

    const report = await run(['jellyfin']);

    expect(calls.filter(isMutation)).toHaveLength(0);
    expect(report.succeeded).toEqual([]);
    expect(report.skipped[0].reason).toContain('Someone is watching on Jellyfin (2 streams)');
  });

  it('updates Jellyfin when nobody is watching', async () => {
    vi.stubEnv('JELLYFIN_URL', JELLYFIN);
    vi.stubEnv('JELLYFIN_API_KEY', 'k');
    const calls = mockFetch([sessions(0), ...fakeUnraid([jellyfin], { jellyfin: 'swap' })]);

    const report = await run(['jellyfin']);

    expect(calls.filter(isMutation)).toHaveLength(1);
    expect(report.succeeded.map((c) => c.containerName)).toEqual(['jellyfin']);
  });

  it('still never updates it twice when two runs overlap (the session check awaits)', async () => {
    vi.stubEnv('JELLYFIN_URL', JELLYFIN);
    vi.stubEnv('JELLYFIN_API_KEY', 'k');
    const calls = mockFetch([sessions(0), ...fakeUnraid([jellyfin], { jellyfin: '504' }, 5)]);

    await Promise.all([run(['jellyfin']), run(['jellyfin'])]);

    expect(calls.filter(isMutation)).toHaveLength(1);
  });
});
