/**
 * Keeps internal-only routes (currently /inngest) off the public internet.
 *
 * The Inngest sidecar calls Mastra directly over the Docker network
 * (http://mastra:4111/inngest), so its requests never pass through a reverse
 * proxy. Anything that arrives through Tailscale Funnel, Traefik or any other
 * proxy carries forwarding headers that the proxy adds itself and a client
 * cannot strip. Rejecting those requests means a too-wide funnel or proxy
 * rule can't expose this route by accident.
 *
 * This matters because the Inngest client runs in dev mode with no signing
 * key, so the Inngest endpoint does not check who is calling.
 */

/** Headers set by reverse proxies (Tailscale serve/Funnel, Traefik, nginx, Cloudflare). */
const PROXY_HEADERS = [
  'tailscale-funnel-request',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-real-ip',
  'forwarded',
  'cf-connecting-ip',
];

export function isProxiedRequest(headers: Headers): boolean {
  return PROXY_HEADERS.some((name) => headers.has(name));
}

export function internalOnly<C extends { req: { raw: Request } }>(
  handler: (c: C) => Response | Promise<Response>,
): (c: C) => Response | Promise<Response> {
  return (c) => {
    const req = c.req.raw;
    if (isProxiedRequest(req.headers)) {
      console.warn(
        `[internal-only] rejected proxied ${req.method} ${new URL(req.url).pathname}`,
      );
      return new Response('Not found', { status: 404 });
    }
    return handler(c);
  };
}
