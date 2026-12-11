/**
 * Client for the HomeData learner (a Python service in shaplabs-homedata, on
 * the `homedata` Docker network). It trains the models, predicts windows,
 * keeps the plans Mastra wrote and scores them against what really happened.
 * Contract: shaplabs-homedata docs/learner-api.md.
 *
 * Env:
 *   LEARNER_URL    e.g. http://homedata-learner:8080
 *   LEARNER_TOKEN  optional bearer token
 */
import { z } from 'zod';

export const modelInfoSchema = z.object({
  id: z.string(),
  version: z.string().optional(),
  trained_through: z.string().optional(),
});

export const windowSchema = z.object({
  start: z.string(),
  end: z.string(),
  probability: z.number().min(0).max(1).optional(),
});

export const windowsResponseSchema = z.object({
  use_case: z.string(),
  date: z.string(),
  timezone: z.string().optional(),
  model: modelInfoSchema,
  windows: z.array(windowSchema).max(500),
});

export const dayScoreSchema = z.object({
  date: z.string(),
  mode: z.enum(['shadow', 'live']).optional(),
  model: modelInfoSchema.optional(),
  windows: z.number(),
  draws: z.number(),
  hits: z.number(),
  misses: z.number(),
  wasted_windows: z.number(),
  hit_rate: z.number().nullable().optional(),
  recirc_minutes: z.number().nullable().optional(),
  burner_minutes: z.number().nullable().optional(),
  gas_ccf: z.number().nullable().optional(),
});

export type ModelInfo = z.infer<typeof modelInfoSchema>;
export type LearnerWindow = z.infer<typeof windowSchema>;
export type WindowsResponse = z.infer<typeof windowsResponseSchema>;
export type DayScore = z.infer<typeof dayScoreSchema>;

/** The learner has no answer for that day yet (not enough data, or no plan to score). */
export class LearnerNotReady extends Error {}

export function learnerConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.LEARNER_URL);
}

function base(): string {
  const url = process.env.LEARNER_URL;
  if (!url) throw new Error('LEARNER_URL is not set');
  return url.replace(/\/$/, '');
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const USE_CASE = /^[a-z0-9-]+$/;

function check(useCase: string, ...dates: string[]): void {
  if (!USE_CASE.test(useCase)) throw new Error(`Bad use case id: ${useCase}`);
  for (const d of dates) if (!DATE.test(d)) throw new Error(`Bad date: ${d}`);
}

async function call<T>(method: 'GET' | 'PUT' | 'POST', path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (process.env.LEARNER_TOKEN) headers.Authorization = `Bearer ${process.env.LEARNER_TOKEN}`;
  const res = await fetch(`${base()}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (res.status === 404 || res.status === 409 || res.status === 503) {
    const text = await res.text().catch(() => '');
    throw new LearnerNotReady(`learner: ${res.status} ${text.slice(0, 200)}`.trim());
  }
  if (!res.ok) throw new Error(`learner answered ${res.status} for ${method} ${path.split('?')[0]}`);
  return schema.parse(await res.json());
}

export const learner = {
  windows(useCase: string, date: string): Promise<WindowsResponse> {
    check(useCase, date);
    return call('GET', `/v1/use-cases/${useCase}/windows?date=${date}`, windowsResponseSchema);
  },

  savePlan(useCase: string, date: string, plan: { mode: 'shadow' | 'live'; model: ModelInfo; windows: LearnerWindow[] }): Promise<unknown> {
    check(useCase, date);
    return call('PUT', `/v1/use-cases/${useCase}/plans/${date}`, z.unknown(), plan);
  },

  score(useCase: string, date: string): Promise<DayScore> {
    check(useCase, date);
    return call('POST', `/v1/use-cases/${useCase}/scores/${date}`, dayScoreSchema, {});
  },

  scores(useCase: string, from: string, to: string): Promise<DayScore[]> {
    check(useCase, from, to);
    return call('GET', `/v1/use-cases/${useCase}/scores?from=${from}&to=${to}`, z.object({ scores: z.array(dayScoreSchema) })).then(
      (r) => r.scores,
    );
  },
};

export type Learner = typeof learner;
