/**
 * Tool integration tests — real tool code, HTTP mocked at the fetch boundary.
 */
import { describe, expect, it } from 'vitest';
import {
  checkRegistryUpdates,
  listDockerContainers,
  updateDockerContainer,
  type CheckRegistryUpdatesOutput,
  type ListDockerContainersOutput,
} from '../../src/mastra/tools/docker-tools';
import { json, mockFetch, unraidContainersResponse } from '../helpers/fetch-mock';

const UNRAID = process.env.UNRAID_API_URL!;

type UpdateOutput = { containerName: string; success: boolean; message: string; error?: string };

const list = async () =>
  (await listDockerContainers.execute!({ stateFilter: null }, {})) as ListDockerContainersOutput;

describe('listDockerContainers', () => {
  it('parses image refs, digest pins and version labels from Unraid', async () => {
    const calls = mockFetch([
      {
        match: UNRAID,
        respond: () =>
          unraidContainersResponse([
            {
              id: 'abc123',
              name: 'radarr',
              image: 'lscr.io/linuxserver/radarr:latest',
              imageId: 'sha256:old',
              labels: { build_version: 'Linuxserver.io version:- 5.2.6.8376-ls123 Build-date:- 2024' },
            },
            {
              id: 'def456',
              name: 'immich_redis',
              image: 'docker.io/valkey/valkey:9@sha256:pinned',
              imageId: 'sha256:x',
              labels: { 'org.opencontainers.image.version': '24.04' }, // OS version — ignored
            },
            { id: 'ghi789', name: 'redis', image: 'redis', imageId: 'sha256:y', labels: null },
          ]),
      },
    ]);

    const out = await list();

    expect(calls[0].headers['x-api-key']).toBe('test-unraid-key');
    expect(out.error).toBeUndefined();
    expect(out.totalCount).toBe(3);
    expect(out.containers[0]).toMatchObject({
      dockerId: 'abc123',
      name: 'radarr',
      image: 'lscr.io/linuxserver/radarr',
      tag: 'latest',
      digestPin: null,
      runningVersion: '5.2.6.8376-ls123',
    });
    expect(out.containers[1]).toMatchObject({
      image: 'docker.io/valkey/valkey',
      tag: '9',
      digestPin: 'sha256:pinned',
      runningVersion: null,
    });
    expect(out.containers[2]).toMatchObject({ image: 'redis', tag: 'latest' });
  });

  it('filters by state', async () => {
    mockFetch([
      {
        match: UNRAID,
        respond: () =>
          unraidContainersResponse([
            { id: '1', name: 'up', image: 'a:1', imageId: 'sha256:a', state: 'RUNNING' },
            { id: '2', name: 'down', image: 'b:1', imageId: 'sha256:b', state: 'EXITED' },
          ]),
      },
    ]);
    const out = (await listDockerContainers.execute!({ stateFilter: 'exited' }, {})) as ListDockerContainersOutput;
    expect(out.containers.map((c) => c.name)).toEqual(['down']);
  });

  it('surfaces HTTP and GraphQL errors instead of throwing', async () => {
    mockFetch([{ match: UNRAID, respond: () => new Response('nope', { status: 403, statusText: 'Forbidden' }) }]);
    expect((await list()).error).toBe('Unraid API 403: Forbidden');

    mockFetch([{ match: UNRAID, respond: () => json({ errors: [{ message: 'bad field' }] }) }]);
    expect((await list()).error).toBe('GraphQL errors: bad field');
  });
});

describe('checkRegistryUpdates', () => {
  const check = async (containers: { image: string; tag: string; localImageId: string }[]) =>
    (await checkRegistryUpdates.execute!({ containers }, {})) as CheckRegistryUpdatesOutput;

  it('reports an update when the remote config digest differs (single-arch)', async () => {
    const calls = mockFetch([
      { match: 'https://ghcr.io/token', respond: () => json({ token: 't' }) },
      {
        match: 'https://ghcr.io/v2/hotio/radarr/manifests/latest',
        respond: () => json({ schemaVersion: 2, config: { digest: 'sha256:new' } }),
      },
    ]);

    const { results } = await check([{ image: 'ghcr.io/hotio/radarr', tag: 'latest', localImageId: 'sha256:old' }]);

    expect(results[0]).toEqual({
      image: 'ghcr.io/hotio/radarr',
      tag: 'latest',
      updateAvailable: true,
      localDigest: 'sha256:old',
      remoteDigest: 'sha256:new',
    });
    expect(calls[1].headers.authorization).toBe('Bearer t');
  });

  it('resolves multi-arch manifest lists to the linux/amd64 image', async () => {
    mockFetch([
      { match: 'https://auth.docker.io/token', respond: () => json({ token: 't' }) },
      {
        match: 'https://registry-1.docker.io/v2/library/redis/manifests/7',
        respond: () =>
          json({
            schemaVersion: 2,
            manifests: [
              { digest: 'sha256:arm', mediaType: 'm', platform: { architecture: 'arm64', os: 'linux' } },
              { digest: 'sha256:amd', mediaType: 'm', platform: { architecture: 'amd64', os: 'linux' } },
            ],
          }),
      },
      {
        match: 'https://registry-1.docker.io/v2/library/redis/manifests/sha256:amd',
        respond: () => json({ config: { digest: 'sha256:current' } }),
      },
    ]);

    const { results } = await check([{ image: 'redis', tag: '7', localImageId: 'sha256:current' }]);
    expect(results[0]).toMatchObject({ updateAvailable: false, remoteDigest: 'sha256:current' });
  });

  it('returns a per-container error instead of failing the batch', async () => {
    mockFetch([{ match: /token/, respond: () => new Response('', { status: 429, statusText: 'Too Many Requests' }) }]);
    const { results } = await check([{ image: 'redis', tag: '7', localImageId: 'sha256:a' }]);
    expect(results[0].updateAvailable).toBe(false);
    expect(results[0].error).toContain('429');
  });
});

describe('updateDockerContainer', () => {
  const input = { containerId: 'abc123', containerName: 'radarr', image: 'lscr.io/linuxserver/radarr', tag: 'latest' };

  it('makes no HTTP calls in dry-run mode', async () => {
    const calls = mockFetch([]);
    const out = (await updateDockerContainer.execute!({ ...input, dryRun: true }, {})) as UpdateOutput;
    expect(out.success).toBe(true);
    expect(out.message).toContain('[dry-run]');
    expect(calls).toHaveLength(0);
  });

  it('falls back to alternate ids until the mutation succeeds', async () => {
    const calls = mockFetch([
      {
        match: (c) => c.url === UNRAID && (c.body ?? '').includes('id: \\"abc123\\"'),
        respond: () => json({ errors: [{ message: 'not found' }] }),
      },
      {
        match: UNRAID,
        respond: () => json({ data: { docker: { updateContainer: { id: 'docker:radarr' } } } }),
      },
    ]);

    const out = (await updateDockerContainer.execute!(input, {})) as UpdateOutput;

    expect(out.success).toBe(true);
    expect(out.message).toContain('id=docker:radarr');
    expect(calls).toHaveLength(2);
  });

  it('reports every attempt when all ids fail', async () => {
    mockFetch([{ match: UNRAID, respond: () => new Response('<html>oops</html>', { status: 500 }) }]);
    const out = (await updateDockerContainer.execute!(input, {})) as UpdateOutput;
    expect(out.success).toBe(false);
    expect(out.error?.split(' | ')).toHaveLength(3);
    expect(out.error).toContain('non-JSON response');
  });
});
