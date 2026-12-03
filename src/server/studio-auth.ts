/**
 * Login for Mastra Studio, separate from the API's JWT auth.
 *
 * Since @mastra/core 1.6, Studio only opens when /api/auth/capabilities
 * returns a logged-in user, and for third-party providers such as
 * MastraJwtAuth that needs a Mastra Enterprise license. SimpleAuth is exempt,
 * so Studio gets its own SimpleAuth provider (`studio.auth`):
 *
 *   - Studio shows a login box; paste MASTRA_STUDIO_TOKEN as the password.
 *     A cookie keeps you signed in for 24 h. A bookmark with
 *     `/studio?auth_header=Bearer%20<token>` also works.
 *   - Only requests from Studio (header `x-mastra-client-type: studio`) use
 *     this provider, with no fallback. Everything else under /api/* still
 *     needs the JWT (MASTRA_JWT_SECRET), so existing API clients are unchanged.
 *
 * Unset (or shorter than 32 characters) = no Studio login; Studio stays locked.
 */
import { SimpleAuth } from '@mastra/core/server';

export const STUDIO_TOKEN_MIN_LENGTH = 32;

export interface StudioUser {
  id: string;
  name: string;
}

export function createStudioAuth(token = process.env.MASTRA_STUDIO_TOKEN): SimpleAuth<StudioUser> | undefined {
  if (!token || token.length < STUDIO_TOKEN_MIN_LENGTH) {
    if (token) console.warn(`[studio-auth] MASTRA_STUDIO_TOKEN is shorter than ${STUDIO_TOKEN_MIN_LENGTH} characters; Studio login is off.`);
    return undefined;
  }
  return new SimpleAuth<StudioUser>({ tokens: { [token]: { id: 'owner', name: 'Owner' } } });
}

/**
 * Studio's "Sign in" button links to `/login` at the server root, ignoring
 * `studioBase` ('/studio'), so it lands on the server's default page instead
 * of Studio's login form. Send it to `/studio/login`, keeping `?redirect=`.
 */
export function studioLoginRedirect(requestUrl: string, studioBase = '/studio'): Response {
  const from = new URL(requestUrl);
  const to = new URL(`${studioBase.replace(/\/$/, '')}/login${from.search}`, from);
  return new Response(null, { status: 302, headers: { Location: to.pathname + to.search } });
}
