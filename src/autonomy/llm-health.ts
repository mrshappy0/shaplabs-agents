/**
 * Tells the owner when an LLM stops working. Plain code, no LLM.
 *
 * Why: on 2026-12-11 OpenAI retired the model behind the monitors. Every call
 * failed for a day and a half, and the only sign was "LLM call failed" in the
 * footer of other alerts.
 *
 * Two sources:
 *   - Real calls. Callers report each failure and success. An error that won't
 *     fix itself (model retired, key refused, no credit) alerts at once; any
 *     other (timeout, overload) alerts when two calls in a row fail.
 *   - A check. From the monitor heartbeat, every few hours and after each
 *     start, ask OpenAI whether each model still exists. This call is free,
 *     and finds a retired model before something needs it.
 *
 * One alert per problem and model, a reminder every day while it lasts, and
 * one message when it works again.
 */
import { agentLog, postAlert } from './budget';
import { bareModel, MODELS_IN_USE } from './models';
import { readStore, updateStore, type LlmProblem } from './state';

export const LLM_HEALTH_RULES = {
  /** Failures in a row before an error that may be temporary is reported. */
  failuresBeforeAlert: 2,
  remindMs: 24 * 3600_000,
  checkEveryMs: 6 * 3600_000,
  checkTimeoutMs: 10_000,
};

const PERMANENT =
  /deprecat|model_not_found|does not exist|no longer (available|supported)|invalid_api_key|incorrect api key|insufficient_quota|exceeded your current quota/i;

/** True when retrying can't help: someone has to change something. */
export function isPermanentLlmError(error: string): boolean {
  return PERMANENT.test(error);
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function problemText(model: string, p: LlmProblem): string {
  const since = Math.floor(Date.parse(p.since) / 1000);
  return (
    `🚨 **LLM not working**: calls to \`${bareModel(model)}\` are failing since <t:${since}:f>.\n` +
    `> ${p.error.replace(/\s+/g, ' ').slice(0, 300)}\n` +
    'Until this is fixed, whatever uses this model falls back to plain rules: alerts still come, but with more ' +
    'noise and no explanation, and updates are judged without a changelog summary. ' +
    (isPermanentLlmError(p.error)
      ? "It won't fix itself: check the model in `src/autonomy/models.ts`, the OpenAI key and the credit."
      : 'It may be temporary. I will say so when it works again.')
  );
}

function needsAlert(p: LlmProblem, now: Date): boolean {
  if (p.alertedAt) return now.getTime() - Date.parse(p.alertedAt) >= LLM_HEALTH_RULES.remindMs;
  return isPermanentLlmError(p.error) || p.failures >= LLM_HEALTH_RULES.failuresBeforeAlert;
}

/** Report a failed LLM call. Never throws. */
export async function recordLlmFailure(model: string, err: unknown, now = new Date(), fromCheck = false): Promise<void> {
  try {
    const problem = updateStore((store) => {
      const problems = (store.llmProblems ??= {});
      const old = problems[model];
      const p: LlmProblem = {
        since: old?.since ?? now.toISOString(),
        failures: (old?.failures ?? 0) + 1,
        error: message(err).slice(0, 500),
        alertedAt: old?.alertedAt,
        // Once a real call has failed, only a real call that works clears it.
        fromCheck: fromCheck && (old?.fromCheck ?? true),
      };
      const alert = needsAlert(p, now);
      if (alert) p.alertedAt = now.toISOString();
      problems[model] = p;
      return alert ? p : null;
    });
    if (!problem) return;
    agentLog('llm.down', { model, since: problem.since, error: problem.error });
    await postAlert(problemText(model, problem));
  } catch (e) {
    console.error('[llm-health] could not record a failure:', e);
  }
}

/** Report an LLM call that worked. Never throws. */
export async function recordLlmSuccess(model: string): Promise<void> {
  try {
    if (!readStore().llmProblems?.[model]) return;
    const cleared = updateStore((store) => {
      const p = store.llmProblems?.[model];
      delete store.llmProblems?.[model];
      return p;
    });
    if (!cleared?.alertedAt) return;
    agentLog('llm.recovered', { model, since: cleared.since });
    await postAlert(`✅ **LLM working again**: \`${bareModel(model)}\` answers normally.`);
  } catch (e) {
    console.error('[llm-health] could not record a success:', e);
  }
}

/**
 * Does OpenAI still have this model? Returns the error, null when it's fine,
 * or undefined when we can't tell (network trouble, an OpenAI outage, a key
 * that may not read the model list).
 */
async function checkModel(model: string, key: string): Promise<string | null | undefined> {
  try {
    const res = await fetch(`https://api.openai.com/v1/models/${encodeURIComponent(bareModel(model))}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(LLM_HEALTH_RULES.checkTimeoutMs),
    });
    if (res.ok) return null;
    const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
    const code = body?.error?.code;
    if (res.status === 404 && code === 'model_not_found') return 'OpenAI no longer has this model (model_not_found).';
    if (res.status === 401 && code === 'invalid_api_key') return 'OpenAI refused the API key (invalid_api_key).';
    return undefined;
  } catch {
    return undefined;
  }
}

let lastCheckAt = 0;

/** Test hook. */
export function resetLlmCheck(): void {
  lastCheckAt = 0;
}

/** Run from the monitor heartbeat: check the models, repeat open alerts daily. Never throws. */
export async function checkLlmHealth(now = new Date()): Promise<void> {
  try {
    // A model we no longer use isn't a problem anymore.
    if (Object.keys(readStore().llmProblems ?? {}).some((m) => !MODELS_IN_USE.includes(m))) {
      updateStore((store) => {
        for (const m of Object.keys(store.llmProblems ?? {})) if (!MODELS_IN_USE.includes(m)) delete store.llmProblems![m];
      });
    }

    const key = process.env.OPENAI_API_KEY;
    if (key && now.getTime() - lastCheckAt >= LLM_HEALTH_RULES.checkEveryMs) {
      lastCheckAt = now.getTime();
      for (const model of MODELS_IN_USE) {
        const error = await checkModel(model, key);
        if (error) await recordLlmFailure(model, error, now, true);
        else if (error === null && readStore().llmProblems?.[model]?.fromCheck) await recordLlmSuccess(model);
      }
    }

    for (const [model, p] of Object.entries(readStore().llmProblems ?? {})) {
      if (!p.alertedAt || !needsAlert(p, now)) continue;
      updateStore((store) => {
        const open = store.llmProblems?.[model];
        if (open) open.alertedAt = now.toISOString();
      });
      await postAlert(problemText(model, p));
    }
  } catch (e) {
    console.error('[llm-health] check failed:', e);
  }
}
