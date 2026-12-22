import { describe, expect, it } from 'vitest';
import {
  extractBreakingChanges,
  notUpdatableByUnraid,
  parseComposePins,
  parseRegistry,
} from '../../src/mastra/tools/docker-tools';

describe('parseRegistry', () => {
  it('maps official Docker Hub images to library/', () => {
    expect(parseRegistry('redis')).toEqual({
      registryUrl: 'https://registry-1.docker.io',
      tokenUrl: 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/redis:pull',
      repo: 'library/redis',
    });
  });

  it('strips docker.io/ prefixes', () => {
    expect(parseRegistry('docker.io/jellyfin/jellyfin').repo).toBe('jellyfin/jellyfin');
    expect(parseRegistry('index.docker.io/library/nginx').repo).toBe('library/nginx');
  });

  it('handles GHCR', () => {
    const r = parseRegistry('ghcr.io/hotio/radarr');
    expect(r.registryUrl).toBe('https://ghcr.io');
    expect(r.repo).toBe('hotio/radarr');
    expect(r.tokenUrl).toContain('scope=repository:hotio/radarr:pull');
  });

  it('routes lscr.io through GHCR', () => {
    const r = parseRegistry('lscr.io/linuxserver/sonarr');
    expect(r.registryUrl).toBe('https://ghcr.io');
    expect(r.repo).toBe('linuxserver/sonarr');
  });
});

describe('parseComposePins', () => {
  it('extracts digest-pinned images with their service names', () => {
    const yaml = [
      'name: immich',
      'services:',
      '  redis:',
      '    image: docker.io/valkey/valkey:9@sha256:abc123',
      '  database:',
      '    image: "ghcr.io/immich-app/postgres:14@sha256:def456"',
      '  server:',
      '    image: ghcr.io/immich-app/immich-server:release',
      'volumes:',
      '  model-cache:',
    ].join('\n');

    expect(parseComposePins(yaml)).toEqual([
      { service: 'redis', image: 'docker.io/valkey/valkey:9', digest: 'sha256:abc123' },
      { service: 'database', image: 'ghcr.io/immich-app/postgres:14', digest: 'sha256:def456' },
    ]);
  });

  it('falls back to a plain scan when there is no services block', () => {
    expect(parseComposePins('    image: foo/bar:1@sha256:aa11')).toEqual([
      { service: 'unknown', image: 'foo/bar:1', digest: 'sha256:aa11' },
    ]);
  });

  it('returns nothing for unpinned compose files', () => {
    expect(parseComposePins('services:\n  app:\n    image: nginx:latest\n')).toEqual([]);
  });
});

describe('extractBreakingChanges', () => {
  it('flags lines with breaking-change keywords, tagged by version', () => {
    const body = [
      '## Changes',
      '- Fixed a typo',
      '- BREAKING: config file renamed',
      '- The legacy API has been removed',
      '- Please backup your database before upgrading',
    ].join('\n');

    expect(extractBreakingChanges(body, 'v2.0.0')).toEqual([
      '[v2.0.0] - BREAKING: config file renamed',
      '[v2.0.0] - The legacy API has been removed',
      '[v2.0.0] - Please backup your database before upgrading',
    ]);
  });

  it('returns nothing for routine notes', () => {
    expect(extractBreakingChanges('- bump deps\n- fix crash on start', 'v1.0.1')).toEqual([]);
  });
});

describe('notUpdatableByUnraid', () => {
  it('lets Unraid update a template container, not a compose one or one without a template', () => {
    expect(notUpdatableByUnraid({ templatePath: '/boot/config/plugins/dockerMan/templates-user/my-radarr.xml' })).toBeNull();
    expect(notUpdatableByUnraid({ templatePath: null })).toMatch(/No Unraid template/);
    expect(
      notUpdatableByUnraid({ templatePath: '/boot/config/plugins/dockerMan/templates-user/my-x.xml', composeProject: 'tfstate', composeFile: null }),
    ).toBe('Part of the "tfstate" compose stack, so Unraid can\'t update it; update it with docker compose there.');
    expect(notUpdatableByUnraid({ templatePath: null, composeProject: 'mastra-app' })).toMatch(/deployed by CI\/CD: merge to main/);
  });
});
