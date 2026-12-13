
import { Mastra } from '@mastra/core/mastra';
import { MastraJwtAuth } from '@mastra/auth';
import { PinoLogger } from '@mastra/loggers';
import { startObservabilityPruning, storage } from './storage';
import { Observability, MastraStorageExporter, SensitiveDataFilter } from '@mastra/observability';
import { bindWakeSchedules } from '../autonomy/schedule';
import { createStudioAuth, studioLoginRedirect } from '../server/studio-auth';
import { dockerUpdateCycleWorkflow } from './workflows/docker-update-cycle-workflow';
import { dockerApplyUpdatesWorkflow } from './workflows/docker-apply-updates-workflow';
import { dockerCronWorkflow } from './workflows/docker-cron-workflow';
import { postUpdateWatchdogWorkflow } from './workflows/post-update-watchdog-workflow';
import { monitorAgentsWorkflow } from './workflows/monitor-agents-workflow';
import { learnedSchedulesWorkflow } from './workflows/learned-schedules-workflow';
import { dockerClassifierAgent } from './agents/docker-classifier-agent';
import { dockerManagerAgent } from './agents/docker-manager-agent';
import { watchdogAgent } from './agents/watchdog-agent';
import { monitorAgent } from './agents/monitor-agent';

export const mastra = new Mastra({
  // dockerCronWorkflow, postUpdateWatchdogWorkflow, monitorAgentsWorkflow and
  // learnedSchedulesWorkflow declare `schedule`, so Mastra's built-in scheduler fires them (rows in
  // LibSQL, see docs/architecture.md).
  workflows: {
    dockerUpdateCycleWorkflow,
    dockerApplyUpdatesWorkflow,
    dockerCronWorkflow,
    postUpdateWatchdogWorkflow,
    monitorAgentsWorkflow,
    learnedSchedulesWorkflow,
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

// Agent wakes are one-off Mastra schedules (src/autonomy/schedule.ts).
bindWakeSchedules(mastra.schedules);
startObservabilityPruning();
