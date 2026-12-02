import { describe, expect, it, vi } from 'vitest';
import { internalOnly, isProxiedRequest } from '../../src/server/internal-only';

const ctx = (headers: Record<string, string> = {}) => ({
  req: { raw: new Request('http://mastra:4111/inngest', { method: 'PUT', headers }) },
});

describe('isProxiedRequest', () => {
  it('treats a direct call (the Inngest sidecar) as internal', () => {
    expect(isProxiedRequest(new Headers({ host: 'mastra:4111' }))).toBe(false);
  });

  it.each([
    ['Tailscale-Funnel-Request', '?1'],
    ['X-Forwarded-For', '203.0.113.7'],
    ['X-Forwarded-Host', 'unraid.example.ts.net:8443'],
    ['X-Real-IP', '203.0.113.7'],
    ['Forwarded', 'for=203.0.113.7'],
    ['CF-Connecting-IP', '203.0.113.7'],
  ])('flags a request carrying %s', (name, value) => {
    expect(isProxiedRequest(new Headers({ [name]: value }))).toBe(true);
  });
});

describe('internalOnly', () => {
  it('passes direct requests to the wrapped handler', async () => {
    const inner = vi.fn(async () => new Response('ok'));
    const res = await internalOnly(inner)(ctx());
    expect(inner).toHaveBeenCalledOnce();
    expect(await res.text()).toBe('ok');
  });

  it('answers proxied requests with 404 and never runs the handler', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const inner = vi.fn(async () => new Response('ok'));
    const res = await internalOnly(inner)(ctx({ 'X-Forwarded-For': '203.0.113.7' }));
    expect(res.status).toBe(404);
    expect(inner).not.toHaveBeenCalled();
  });
});
