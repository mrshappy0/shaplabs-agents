/**
 * Every OpenAI model the app uses, in one place.
 *
 * OpenAI retires models on a date (https://developers.openai.com/api/docs/deprecations).
 * When that happens, change it here, and its price in config.ts.
 * llm-health.ts checks that each of these still exists and alerts if one doesn't.
 */

/** Monitor and watchdog brains, changelog summaries, plain read-only chat questions. */
export const CHEAP_MODEL = 'openai/gpt-6.1-terra';

/** The chat agent, for everything else. */
export const STRONG_MODEL = 'openai/gpt-5.2';

/**
 * Decides the chat route. OpenAI's decision endpoint returns a probability for
 * each choice (needed for the confidence threshold); gpt-6-luna is the
 * documented model for it, at $0.10 per million input tokens.
 */
export const ROUTER_MODEL = 'openai/gpt-6-luna';

export const MODELS_IN_USE: readonly string[] = [CHEAP_MODEL, STRONG_MODEL, ROUTER_MODEL];

/** "openai/gpt-x" → "gpt-x", the name OpenAI's own API uses. */
export const bareModel = (model: string) => model.replace(/^openai\//, '');
