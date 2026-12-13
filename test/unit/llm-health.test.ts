/** LLM outage alerts (src/autonomy/llm-health.ts). */
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkLlmHealth, isPermanentLlmError, recordLlmFailure, recordLlmSuccess, resetLlmCheck } from '../../src/autonomy/llm-health';
import { CHEAP_MODEL, MODELS_IN_USE, STRONG_MODEL } from '../../src/autonomy/models';
import { agentStatePath, readStore } from '../../src/autonomy/state';
import { json, mockFetch, type RecordedCall } from '../helpers/fetch-mock';

// The error prod got on 2026-12-11.
const RETIRED = new Error('The model `gpt-5-mini` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations');
const T0 = Date.parse('2026-12-11T18:21:00Z');
const at = (hours: number) => new Date(T0 + hours * 3600_000);

let calls: RecordedCall[];
let modelReply: (url: string) => Response;

const posts = () => calls.filter((c) => c.url.includes('discord.com')).map((c) => JSON.parse(c.body!).content as string);
const checks = () => calls.filter((c) => c.url.includes('/v1/models/')).length;

beforeEach(() => {
  rmSync(agentStatePath(), { force: true });
  resetLlmCheck();
  modelReply = () => json({ id: 'ok' });
  calls = mockFetch([
    { method: 'POST', match: /discord\.com\/api\/v10\/channels\/test-channel\/messages$/, respond: () => json({ id: 'm1' }) },
    { match: 'https://api.openai.com/v1/models/', respond: (c) => modelReply(c.url) },
  ]);
});
afterEach(() => rmSync(agentStatePath(), { force: true }));

describe('failed calls', () => {
  it('tells permanent errors from temporary ones', () => {
    expect(isPermanentLlmError(RETIRED.message)).toBe(true);
    expect(isPermanentLlmError('You exceeded your current quota, please check your plan')).toBe(true);
    expect(isPermanentLlmError('Request timed out')).toBe(false);
  });

  it('alerts at once for a retired model, and only once', async () => {
    await recordLlmFailure(CHEAP_MODEL, RETIRED, at(0));
    await recordLlmFailure(CHEAP_MODEL, RETIRED, at(11));
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatch(/LLM not working[\s\S]*deprecated[\s\S]*won't fix itself/);
  });

  it('waits for a second failure in a row when the error may be temporary', async () => {
    await recordLlmFailure(CHEAP_MODEL, new Error('timed out'), at(0));
    await recordLlmSuccess(CHEAP_MODEL);
    await recordLlmFailure(CHEAP_MODEL, new Error('timed out'), at(1));
    expect(posts()).toHaveLength(0);
    await recordLlmFailure(CHEAP_MODEL, new Error('timed out'), at(2));
    expect(posts()).toHaveLength(1);
  });

  it('says when it works again', async () => {
    await recordLlmFailure(CHEAP_MODEL, RETIRED, at(0));
    await recordLlmSuccess(CHEAP_MODEL);
    expect(posts()[1]).toMatch(/working again/);
    expect(readStore().llmProblems).toEqual({});
  });
});

describe('the heartbeat check', () => {
  it('finds a retired model before anything calls it, and clears it when it is back', async () => {
    modelReply = (url) => (url.endsWith('gpt-5.2') ? json({ error: { code: 'model_not_found' } }, 404) : json({ id: 'ok' }));
    await checkLlmHealth(at(0));
    expect(posts()).toEqual([expect.stringMatching(/LLM not working\*\*: calls to `gpt-5.2`/)]);

    modelReply = () => json({ id: 'ok' });
    await checkLlmHealth(at(7));
    expect(posts()[1]).toMatch(/working again/);
  });

  it('asks every few hours, not on every heartbeat', async () => {
    await checkLlmHealth(at(0));
    await checkLlmHealth(at(0.5));
    expect(checks()).toBe(MODELS_IN_USE.length);
    await checkLlmHealth(at(6));
    expect(checks()).toBe(MODELS_IN_USE.length * 2);
  });

  it('stays quiet when it cannot tell: OpenAI down, no network, a key that may not list models', async () => {
    const replies = [() => json({}, 503), () => json({ error: { code: 'insufficient_permissions' } }, 403), () => { throw new Error('offline'); }];
    for (const [i, reply] of replies.entries()) {
      modelReply = reply;
      await checkLlmHealth(at(i * 7));
    }
    expect(posts()).toHaveLength(0);
  });

  it('reminds daily while a real call keeps failing, even if the model still exists', async () => {
    await recordLlmFailure(STRONG_MODEL, new Error('insufficient_quota'), at(0));
    await checkLlmHealth(at(12));
    expect(posts()).toHaveLength(1);
    await checkLlmHealth(at(25));
    expect(posts()).toHaveLength(2);
    await checkLlmHealth(at(25.5));
    expect(posts()).toHaveLength(2);
  });

  it('forgets a model we stopped using', async () => {
    await recordLlmFailure('openai/gpt-5-mini', RETIRED, at(0));
    await checkLlmHealth(at(48));
    expect(readStore().llmProblems).toEqual({});
    expect(posts()).toHaveLength(1);
  });
});
