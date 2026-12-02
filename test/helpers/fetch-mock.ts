import { vi } from 'vitest';

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

type Responder = (call: RecordedCall) => Response | Promise<Response>;

interface Route {
  method?: string;
  match: string | RegExp | ((call: RecordedCall) => boolean);
  respond: Responder;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Install a routing fetch mock. Routes are tried in order; the first match
 * wins. Unmatched requests throw so tests fail loudly on unexpected calls.
 * Returns the list of recorded calls for assertions.
 */
export function mockFetch(routes: Route[]): RecordedCall[] {
  const calls: RecordedCall[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      const call: RecordedCall = {
        url,
        method: (init?.method ?? 'GET').toUpperCase(),
        headers,
        body: typeof init?.body === 'string' ? init.body : undefined,
      };
      calls.push(call);

      for (const route of routes) {
        if (route.method && route.method.toUpperCase() !== call.method) continue;
        const ok =
          typeof route.match === 'string'
            ? url === route.match || url.startsWith(route.match)
            : route.match instanceof RegExp
              ? route.match.test(url)
              : route.match(call);
        if (ok) return route.respond(call);
      }
      throw new Error(`Unmocked fetch: ${call.method} ${url}`);
    }),
  );

  return calls;
}

// ── Fixtures for the Unraid GraphQL API and container registries ─────────────

export interface FakeContainer {
  id: string;
  name: string;
  image: string; // e.g. "lscr.io/linuxserver/radarr:latest"
  imageId: string; // sha256:...
  state?: string;
  /** Docker status text, e.g. "Up 5 minutes (healthy)". Defaults to "Up 2 days". */
  status?: string;
  labels?: Record<string, string> | null;
  /** Unraid template path. Defaults to a dockerMan template; pass null for compose-managed containers. */
  templatePath?: string | null;
}

export function unraidContainersResponse(containers: FakeContainer[]): Response {
  return json({
    data: {
      docker: {
        containers: containers.map((c) => ({
          id: c.id,
          names: [`/${c.name}`],
          image: c.image,
          imageId: c.imageId,
          state: c.state ?? 'RUNNING',
          status: c.status ?? 'Up 2 days',
          autoStart: true,
          labels: c.labels ?? {},
          templatePath:
            c.templatePath === undefined
              ? `/boot/config/plugins/dockerMan/templates-user/my-${c.name}.xml`
              : c.templatePath,
        })),
      },
    },
  });
}

/** Routes that make every registry (Docker Hub / GHCR) report `digest` for any tag. */
export function registryRoutes(digest: string): Route[] {
  return [
    { match: /^https:\/\/(auth\.docker\.io|ghcr\.io)\/token/, respond: () => json({ token: 'reg-token' }) },
    {
      match: /\/v2\/.+\/manifests\//,
      respond: () => json({ schemaVersion: 2, config: { digest } }),
    },
  ];
}
