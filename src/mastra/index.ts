
import { Mastra } from '@mastra/core/mastra';
import { MastraJwtAuth } from '@mastra/auth';
import { PinoLogger } from '@mastra/loggers';
import { startObservabilityPruning, storage } from './storage';
import { Observability, MastraStorageExporter, SensitiveDataFilter } from '@mastra/observability';
import { serve } from '@mastra/inngest';
import { inngest } from './inngest';
import { createDiscordRouteHandler } from '../server/discord-route';
import { startDiscordGateway } from '../server/discord-gateway';
import { internalOnly } from '../server/internal-only';
import { createStudioAuth, studioLoginRedirect } from '../server/studio-auth';
import { dockerUpdateCycleWorkflow } from './workflows/docker-update-cycle-workflow';
import { dockerApplyUpdatesWorkflow } from './workflows/docker-apply-updates-workflow';
import { dockerCronWorkflow } from './workflows/docker-cron-workflow';
import { postUpdateWatchdogWorkflow } from './workflows/post-update-watchdog-workflow';
import { monitorAgentsWorkflow } from './workflows/monitor-agents-workflow';
// import { dockerCronTestWorkflow } from './workflows/docker-cron-test-workflow';
import { dockerClassifierAgent } from './agents/docker-classifier-agent';
import { dockerManagerAgent } from './agents/docker-manager-agent';
import { watchdogAgent } from './agents/watchdog-agent';
import { monitorAgent } from './agents/monitor-agent';

export const mastra = new Mastra({
  workflows: { dockerUpdateCycleWorkflow, dockerApplyUpdatesWorkflow, dockerCronWorkflow, postUpdateWatchdogWorkflow, monitorAgentsWorkflow,
    // dockerCronTestWorkflow: Runs the Docker Manager Agent every two minutes — enable for testing
    // dockerCronTestWorkflow
  },
  agents: { dockerClassifierAgent, dockerManagerAgent, watchdogAgent, monitorAgent },
  // Studio has its own login (MASTRA_STUDIO_TOKEN); the API below keeps JWT auth.
  // See src/server/studio-auth.ts for why.
  studio: { auth: createStudioAuth() },
  server: {
    host: '0.0.0.0',
    studioBase: '/studio',
    auth: new MastraJwtAuth({
      secret: process.env.MASTRA_JWT_SECRET!,
      public: [
        '/discord',       // Ed25519 signature-verified by Discord
        '/inngest',       // Not funneled; proxied requests rejected by internalOnly()
        '/studio/*',      // Studio SPA + static assets
        '/studio',        // Studio root
        '/login',         // Redirects to /studio/login (Studio's Sign in button links here)
      ],
      protected: ['/api/*'],
    }),
    // Custom routes must live outside `/api` (reserved for built-in Mastra
    // routes since Mastra 1.x; the server refuses to start otherwise).
    apiRoutes: [
      {
        // Studio's Sign in button ignores studioBase; see studio-auth.ts.
        path: '/login',
        method: 'GET' as const,
        createHandler: async () => (c: { req: { url: string } }) => studioLoginRedirect(c.req.url),
      },
      {
        path: '/inngest',
        method: 'ALL' as const,
        // Inngest reaches this over the Docker network only; refuse anything
        // that came through a proxy such as Tailscale Funnel (see internal-only.ts).
        createHandler: async ({ mastra }: { mastra: Mastra }) => internalOnly(serve({ mastra, inngest })),
      },
      {
        path: '/discord',
        method: 'POST' as const,
        createHandler: async ({ mastra }: { mastra: Mastra }) => createDiscordRouteHandler(mastra),
      },
    ],
  },
  storage,
  logger: new PinoLogger({
    name: 'Mastra',
    level: 'info',
  }),
  observability: new Observability({
    configs: {
      default: {
        serviceName: 'mastra',
        exporters: [
          // Traces and cost/token metrics to the observability store (DuckDB):
          // Studio's traces and Metrics pages, and the chat cost limits.
          new MastraStorageExporter(),
        ],
        spanOutputProcessors: [
          new SensitiveDataFilter(), // Redacts sensitive data like passwords, tokens, keys
        ],
      },
    },
  }),
});

startDiscordGateway(mastra);
startObservabilityPruning();
