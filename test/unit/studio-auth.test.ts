/**
 * Studio login: SimpleAuth for Studio, JWT for the API.
 *
 * The capabilities checks use Mastra's own buildCapabilities (what
 * GET /api/auth/capabilities returns), which is what decides whether Studio
 * shows "Authentication Required".
 */
import { MastraJwtAuth } from '@mastra/auth';
import { buildCapabilities } from '@mastra/core/auth/ee';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStudioAuth, studioLoginRedirect } from '../../src/server/studio-auth';

const TOKEN = 'x'.repeat(40);
const withBearer = (token: string) => new Request('http://tower:4111/api/auth/capabilities', { headers: { Authorization: `Bearer ${token}` } });
const authReq = (r: Request) => ({ raw: r, headers: r.headers, header: (n: string) => r.headers.get(n) ?? undefined });

describe('createStudioAuth', () => {
  it('is off without a token, or with one too short to be safe', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(createStudioAuth(undefined)).toBeUndefined();
    expect(createStudioAuth('short')).toBeUndefined();
  });

  it('accepts exactly the configured token', async () => {
    const auth = createStudioAuth(TOKEN)!;
    expect(await auth.authenticateToken(TOKEN, authReq(withBearer(TOKEN)))).toMatchObject({ id: 'owner' });
    expect(await auth.authenticateToken('y'.repeat(40), authReq(withBearer('y'.repeat(40))))).toBeNull();
  });

  it('signs in with the token as the password (the Studio login box)', async () => {
    const auth = createStudioAuth(TOKEN)!;
    const ok = await auth.signIn('anything', TOKEN, new Request('http://tower:4111/api/auth/credentials/sign-in'));
    expect(ok.user).toMatchObject({ id: 'owner' });
    await expect(auth.signIn('anything', 'wrong', new Request('http://tower:4111/'))).rejects.toThrow();
  });
});

describe('what Studio sees from /api/auth/capabilities (production, no license)', () => {
  // Mastra skips the license check outside production, so emulate prod.
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('MASTRA_DEV', '');
    vi.stubEnv('MASTRA_EE_LICENSE', '');
  });

  it('a logged-in user with the Studio token, so Studio opens', async () => {
    const caps = await buildCapabilities(createStudioAuth(TOKEN)!, withBearer(TOKEN));
    expect(caps).toMatchObject({ enabled: true, user: { id: 'owner' } });
  });

  it('a login box and no user without the token', async () => {
    const caps = await buildCapabilities(createStudioAuth(TOKEN)!, new Request('http://tower:4111/api/auth/capabilities'));
    expect(caps).toMatchObject({ enabled: true, login: { type: 'credentials' } });
    expect('user' in caps).toBe(false);
  });

  it('never a user with JWT auth alone, even with a valid token (why Studio was locked)', async () => {
    const secret = 's'.repeat(32);
    const jwtAuth = new MastraJwtAuth({ secret });
    const { createHmac } = await import('node:crypto');
    const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = b({ alg: 'HS256', typ: 'JWT' });
    const body = b({ sub: 'studio-joe', exp: Math.floor(Date.now() / 1000) + 60 });
    const jwt = `${head}.${body}.${createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')}`;

    expect(await jwtAuth.authenticateToken(jwt)).toMatchObject({ sub: 'studio-joe' });
    // @mastra/auth and @mastra/core each bundle their own provider base class.
    const caps = await buildCapabilities(jwtAuth as unknown as Parameters<typeof buildCapabilities>[0], withBearer(jwt));
    expect('user' in caps).toBe(false);
  });
});

describe('studioLoginRedirect', () => {
  it("sends Studio's /login link to /studio/login and keeps the redirect target", () => {
    const res = studioLoginRedirect('http://192.168.1.195:4111/login?redirect=http%3A%2F%2F192.168.1.195%3A4111%2Fstudio');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/studio/login?redirect=http%3A%2F%2F192.168.1.195%3A4111%2Fstudio');
  });

  it('works without a query string and stays on the same host', () => {
    expect(studioLoginRedirect('http://tower:4111/login').headers.get('location')).toBe('/studio/login');
  });
});
