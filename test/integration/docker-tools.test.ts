/**
 * Tool integration tests — real tool code, HTTP mocked at the fetch boundary.
 */
import { noopObserve } from '@mastra/core/tools';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkRegistryUpdates,
  takeRegistryStats,
  listDockerContainers,
  updateDockerContainer,
  resetRegistryState,
  simulateRestartForTests,
  GHCR_PACING,
  UPDATE_MUTATION_TIMING,
  type CheckRegistryUpdatesOutput,
  type ListDockerContainersOutput,
  type UpdateDockerContainerOutput,
} from '../../src/mastra/tools/docker-tools';
import { json, mockFetch, unraidContainersResponse } from '../helpers/fetch-mock';
import { writeFileSync } from 'node:fs';
import { registryCachePath } from '../../src/utils/registry-cache';

const UNRAID = process.env.UNRAID_API_URL!;
/** Tools called directly (as the workflows do) need an observe context. */
const ctx = { observe: noopObserve };

const list = async () =>
  (await listDockerContainers.execute!({ stateFilter: null }, ctx)) as ListDockerContainersOutput;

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
    expect(out.containers[0].templatePath).toContain('my-radarr.xml');
    expect(JSON.parse(calls[0].body!).query).toContain('templatePath');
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
    const out = (await listDockerContainers.execute!({ stateFilter: 'exited' }, ctx)) as ListDockerContainersOutput;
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
  beforeEach(() => resetRegistryState());

  const check = async (containers: { image: string; tag: string; localImageId: string }[]) =>
    (await checkRegistryUpdates.execute!({ containers }, ctx)) as CheckRegistryUpdatesOutput;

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
      remoteVersion: null, // this registry mock serves no config blob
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

describe('checkRegistryUpdates: Docker Hub quota', () => {
  beforeEach(() => resetRegistryState());

  const check = async (containers: { image: string; tag: string; localImageId: string }[]) =>
    (await checkRegistryUpdates.execute!({ containers }, ctx)) as CheckRegistryUpdatesOutput;

  const withDigest = (body: unknown, digest: string) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'docker-content-digest': digest } });

  it('uses a free HEAD and skips the counted GETs when the tag has not moved', async () => {
    const calls = mockFetch([
      { match: 'https://auth.docker.io/token', respond: () => json({ token: 't' }) },
      {
        method: 'HEAD',
        match: 'https://registry-1.docker.io/v2/library/redis/manifests/7',
        respond: () => new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:index' } }),
      },
      {
        method: 'GET',
        match: 'https://registry-1.docker.io/v2/library/redis/manifests/7',
        respond: () =>
          withDigest(
            { manifests: [{ digest: 'sha256:amd', mediaType: 'm', platform: { architecture: 'amd64', os: 'linux' } }] },
            'sha256:index',
          ),
      },
      {
        method: 'GET',
        match: 'https://registry-1.docker.io/v2/library/redis/manifests/sha256:amd',
        respond: () => withDigest({ config: { digest: 'sha256:cfg' } }, 'sha256:amd'),
      },
    ]);
    const gets = () => calls.filter((c) => c.method === 'GET' && c.url.includes('/manifests/')).length;

    const first = await check([{ image: 'redis', tag: '7', localImageId: 'sha256:cfg' }]);
    expect(first.results[0]).toMatchObject({ updateAvailable: false, remoteDigest: 'sha256:cfg' });
    expect(gets()).toBe(2);

    const second = await check([{ image: 'redis', tag: '7', localImageId: 'sha256:old' }]);
    expect(second.results[0]).toMatchObject({ updateAvailable: true, remoteDigest: 'sha256:cfg' });
    expect(gets()).toBe(2); // no new counted pulls
  });

  it('stops calling Docker Hub after a 429 instead of burning the quota Unraid needs', async () => {
    const calls = mockFetch([
      { match: 'https://auth.docker.io/token', respond: () => json({ token: 't' }) },
      { method: 'HEAD', match: /registry-1\.docker\.io/, respond: () => new Response(null, { status: 200 }) },
      {
        method: 'GET',
        match: /registry-1\.docker\.io/,
        respond: () => new Response('{}', { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '600' } }),
      },
    ]);

    const first = await check([{ image: 'redis', tag: '7', localImageId: 'sha256:a' }]);
    expect(first.results[0].error).toContain('rate limit');
    expect(first.results[0].updateAvailable).toBe(false);

    const before = calls.filter((c) => c.url.includes('registry-1.docker.io')).length;
    const second = await check([{ image: 'ollama/ollama', tag: 'latest', localImageId: 'sha256:b' }]);
    expect(second.results[0].error).toContain('skipping Docker Hub checks');
    expect(calls.filter((c) => c.url.includes('registry-1.docker.io')).length).toBe(before);
  });

  it('explains a container whose tag was re-pulled but not recreated, without any network call', async () => {
    const calls = mockFetch([]);
    const out = await check([{ image: 'sha256', tag: '0123abcd', localImageId: 'sha256:0123abcd' }]);
    expect(out.results[0].error).toContain('not recreated');
    expect(calls).toHaveLength(0);
  });
});

describe('updateDockerContainer', () => {
  const input = { containerId: 'abc123', containerName: 'radarr', image: 'lscr.io/linuxserver/radarr', tag: 'latest' };
  const update = async () => (await updateDockerContainer.execute!(input, ctx)) as UpdateDockerContainerOutput;

  beforeEach(() => {
    UPDATE_MUTATION_TIMING.timeoutMs = 15 * 60_000;
  });

  it('makes no HTTP calls in dry-run mode', async () => {
    const calls = mockFetch([]);
    const out = (await updateDockerContainer.execute!({ ...input, dryRun: true }, ctx)) as UpdateDockerContainerOutput;
    expect(out.success).toBe(true);
    expect(out.message).toContain('[dry-run]');
    expect(calls).toHaveLength(0);
  });

  it('sends one mutation with the exact container id and returns the new imageId', async () => {
    const calls = mockFetch([
      {
        match: UNRAID,
        respond: () => json({ data: { docker: { updateContainer: { id: 'new-id', imageId: 'sha256:new', state: 'RUNNING' } } } }),
      },
    ]);

    const out = await update();

    expect(out).toMatchObject({ outcome: 'completed', success: true, newImageId: 'sha256:new' });
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0].body!);
    expect(body.variables).toEqual({ id: 'abc123' });
    expect(body.query).toContain('$id: PrefixedID!');
  });

  it('does not retry with guessed ids when Unraid rejects the id', async () => {
    const calls = mockFetch([{ match: UNRAID, respond: () => json({ errors: [{ message: 'Container abc123 not found' }] }) }]);

    const out = await update();

    expect(out).toMatchObject({ outcome: 'failed', success: false, error: 'Container abc123 not found' });
    expect(calls).toHaveLength(1);
  });

  it("treats the proxy's 504 as still in progress, not as a failure", async () => {
    // Unraid's nginx gives up after 60 s while update_container keeps running.
    const calls = mockFetch([
      { match: UNRAID, respond: () => new Response('<html>504 Gateway Time-out</html>', { status: 504 }) },
    ]);

    const out = await update();

    expect(out.outcome).toBe('in_progress');
    expect(out.success).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('treats a client timeout as still in progress', async () => {
    UPDATE_MUTATION_TIMING.timeoutMs = 5;
    mockFetch([
      {
        match: UNRAID,
        respond: () => {
          throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
        },
      },
    ]);

    const out = await update();

    expect(out.outcome).toBe('in_progress');
    expect(out.message).toContain('no response after');
  });

  it('fails fast when Unraid cannot be reached at all', async () => {
    mockFetch([
      {
        match: UNRAID,
        respond: () => {
          throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        },
      },
    ]);

    const out = await update();

    expect(out.outcome).toBe('failed');
    expect(out.error).toContain('ECONNREFUSED');
  });

  it('reports a non-JSON error page as a failure', async () => {
    mockFetch([{ match: UNRAID, respond: () => new Response('<html>oops</html>', { status: 500 }) }]);
    const out = await update();
    expect(out.outcome).toBe('failed');
    expect(out.error).toContain('non-JSON response');
  });
});

describe('checkRegistryUpdates: version of the new image', () => {
  beforeEach(() => resetRegistryState());

  it('reads the app version from the new image config labels, and only for updates', async () => {
    const calls = mockFetch([
      { match: /ghcr\.io\/token/, respond: () => json({ token: 't' }) },
      { match: 'https://ghcr.io/v2/hotio/radarr/manifests/latest', respond: () => json({ schemaVersion: 2, config: { digest: 'sha256:new' } }) },
      { match: 'https://ghcr.io/v2/hotio/sonarr/manifests/latest', respond: () => json({ schemaVersion: 2, config: { digest: 'sha256:same' } }) },
      {
        match: 'https://ghcr.io/v2/hotio/radarr/blobs/sha256:new',
        respond: () => json({ config: { Labels: { 'org.opencontainers.image.version': '7.0.3.10918' } } }),
      },
    ]);

    const { results } = await checkRegistryUpdates.execute!(
      {
        containers: [
          { image: 'ghcr.io/hotio/radarr', tag: 'latest', localImageId: 'sha256:old' },
          { image: 'ghcr.io/hotio/sonarr', tag: 'latest', localImageId: 'sha256:same' },
        ],
      },
      ctx,
    ) as { results: Array<{ image: string; remoteVersion?: string | null }> };

    expect(results.find((r) => r.image.endsWith('radarr'))!.remoteVersion).toBe('7.0.3.10918');
    expect(results.find((r) => r.image.endsWith('sonarr'))!.remoteVersion).toBeNull();
    expect(calls.filter((c) => c.url.includes('/blobs/'))).toHaveLength(1);
  });
});

describe('checkRegistryUpdates: rate limits are logged and named correctly', () => {
  beforeEach(() => {
    resetRegistryState();
    GHCR_PACING.retryDelaysMs = [1, 1];
  });

  it('says which registry limited us, without the Docker Hub hint for ghcr, and logs the details', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockFetch([
      { match: /ghcr\.io\/token/, respond: () => json({ token: 't' }) },
      {
        match: /ghcr\.io\/v2\//,
        respond: () => new Response('{}', { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '30' } }),
      },
    ]);

    const { results } = (await checkRegistryUpdates.execute!(
      { containers: [{ image: 'ghcr.io/immich-app/postgres', tag: '16', localImageId: 'sha256:a' }] },
      ctx,
    )) as CheckRegistryUpdatesOutput;

    expect(results[0].error).toContain("GitHub's registry (ghcr.io) rate limit reached (HTTP 429)");
    expect(results[0].error).not.toContain('DOCKERHUB');
    const logged = out.mock.calls.map((c) => String(c[0])).find((l) => l.includes('registry.rate-limited'))!;
    expect(logged).toContain('registry=ghcr.io');
    expect(logged).toContain('retryAfterS=30');
    expect(takeRegistryStats()['ghcr.io']).toMatch(/rate-limited/);
  });
});

describe('checkRegistryUpdates: ghcr pacing', () => {
  beforeEach(() => {
    resetRegistryState();
    GHCR_PACING.retryDelaysMs = [1, 1];
  });

  it('retries a ghcr burst 429 instead of leaving the container unchecked', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let limited = 0;
    mockFetch([
      { match: /ghcr\.io\/token/, respond: () => json({ token: 't' }) },
      {
        match: /ghcr\.io\/v2\/.*\/manifests\//,
        respond: () => {
          if (limited++ < 1) return new Response('{}', { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '0' } });
          return new Response(JSON.stringify({ config: { digest: 'sha256:same' } }), {
            status: 200,
            headers: { 'docker-content-digest': 'sha256:m1' },
          });
        },
      },
    ]);

    const { results } = (await checkRegistryUpdates.execute!(
      { containers: [{ image: 'ghcr.io/immich-app/postgres', tag: '16', localImageId: 'sha256:same' }] },
      ctx,
    )) as CheckRegistryUpdatesOutput;

    expect(results[0].error).toBeUndefined();
    expect(results[0].updateAvailable).toBe(false);
  });

  it('runs at most GHCR_PACING.concurrency ghcr checks at once', async () => {
    let active = 0;
    let peak = 0;
    mockFetch([
      {
        match: /ghcr\.io\/token/,
        respond: async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
          return json({ token: 't' });
        },
      },
      {
        match: /ghcr\.io\/v2\//,
        respond: () =>
          new Response(JSON.stringify({ config: { digest: 'sha256:same' } }), {
            status: 200,
            headers: { 'docker-content-digest': 'sha256:m1' },
          }),
      },
    ]);

    const containers = Array.from({ length: 12 }, (_, i) => ({ image: `ghcr.io/o/app${i}`, tag: 'latest', localImageId: 'sha256:same' }));
    const { results } = (await checkRegistryUpdates.execute!({ containers }, ctx)) as CheckRegistryUpdatesOutput;

    expect(results.every((r) => !r.error)).toBe(true);
    expect(peak).toBeLessThanOrEqual(GHCR_PACING.concurrency);
  });
});

describe('checkRegistryUpdates: the lookup cache survives a restart', () => {
  beforeEach(() => resetRegistryState());

  const withDigest = (body: unknown, digest: string) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'docker-content-digest': digest } });

  const ghcrRegistry = () =>
    mockFetch([
      { match: /ghcr\.io\/token/, respond: () => json({ token: 't' }) },
      {
        method: 'HEAD',
        match: 'https://ghcr.io/v2/linuxserver/jellyfin/manifests/latest',
        respond: () => new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:index' } }),
      },
      {
        method: 'GET',
        match: 'https://ghcr.io/v2/linuxserver/jellyfin/manifests/latest',
        respond: () =>
          withDigest(
            { manifests: [{ digest: 'sha256:amd', mediaType: 'm', platform: { architecture: 'amd64', os: 'linux' } }] },
            'sha256:index',
          ),
      },
      {
        method: 'GET',
        match: 'https://ghcr.io/v2/linuxserver/jellyfin/manifests/sha256:amd',
        respond: () => withDigest({ config: { digest: 'sha256:cfg' } }, 'sha256:amd'),
      },
    ]);

  const check = async () =>
    (await checkRegistryUpdates.execute!(
      { containers: [{ image: 'lscr.io/linuxserver/jellyfin', tag: 'latest', localImageId: 'sha256:cfg' }] },
      ctx,
    )) as CheckRegistryUpdatesOutput;

  it('needs only the token and a HEAD after a restart when the tag has not moved', async () => {
    const calls = ghcrRegistry();
    expect((await check()).results[0]).toMatchObject({ updateAvailable: false, remoteDigest: 'sha256:cfg' });
    const before = calls.length;
    expect(before).toBe(4); // token, HEAD, index GET, platform GET

    simulateRestartForTests();
    expect((await check()).results[0]).toMatchObject({ updateAvailable: false, remoteDigest: 'sha256:cfg' });
    expect(calls.slice(before).map((c) => c.method)).toEqual(['GET', 'HEAD']); // token, HEAD
  });

  it('starts from an empty cache when the saved file is corrupt', async () => {
    writeFileSync(registryCachePath(), '{not json');
    const calls = ghcrRegistry();
    expect((await check()).results[0]).toMatchObject({ updateAvailable: false, remoteDigest: 'sha256:cfg' });
    expect(calls).toHaveLength(4);
  });
});
