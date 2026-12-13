/**
 * Chat cost control: model routing and the TokenCostControl limits on the
 * Discord chat agent. No LLM calls: the decision model is a stub and the cost
 * limits read metrics written straight into an in-memory DuckDB store.
 */
import { randomUUID } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { Mastra } from '@mastra/core/mastra';
import type { ProcessInputArgs, ProcessInputStepArgs, TokenCostControl } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { DuckDBStore } from '@mastra/duckdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_CHEAP_MODEL,
  CHAT_STRONG_MODEL,
  ChatModelRouter,
  READ_ONLY_CHAT_TOOLS,
  budgetReply,
  chatCostControls,
  chatInputProcessors,
  chatModelRouter,
  keepStrongModel,
  onChatBudgetViolation,
  resetChatBudgetAlerts,
} from '../../src/mastra/agents/chat-cost-control';
import { observabilityDbPath } from '../../src/mastra/storage';
import { json, mockFetch } from '../helpers/fetch-mock';

function userMessage(text: string): MastraDBMessage {
  return {
    id: randomUUID(),
    role: 'user',
    createdAt: new Date(),
    content: { format: 2, parts: [{ type: 'text', text }] },
  } as MastraDBMessage;
}

function inputArgs(text: string, state: Record<string, unknown> = {}): ProcessInputArgs {
  const messages = [userMessage(text)];
  return { messages, state, systemMessages: [], abort: vi.fn() } as unknown as ProcessInputArgs;
}

function stepArgs(state: Record<string, unknown>, extra: Partial<ProcessInputStepArgs> = {}): ProcessInputStepArgs {
  return {
    messages: [],
    state,
    stepNumber: 0,
    steps: [],
    systemMessages: [],
    model: CHAT_STRONG_MODEL,
    abort: vi.fn(),
    ...extra,
  } as unknown as ProcessInputStepArgs;
}

describe('keepStrongModel (rules before the classifier)', () => {
  it.each([
    "what's pending?",
    'what are you ignoring?',
    'which containers have updates?',
    'is radarr up to date?',
    'list the monitor alerts',
    'any updates for sonarr?',
  ])('lets the classifier consider a plain question: %s', (text) => {
    expect(keepStrongModel(text)).toBeNull();
  });

  it.each([
    ['yes', 'asks for or confirms an action'],
    ['do it', 'asks for or confirms an action'],
    ['update radarr', 'asks for or confirms an action'],
    ['apply the safe ones', 'asks for or confirms an action'],
    ['ignore the garage lock alert', 'asks for or confirms an action'],
    ['can you check jellyfin?', 'asks for or confirms an action'],
    ['mute network alerts for a week', 'asks for or confirms an action'],
    ['why did plex fail?', 'needs a diagnosis or judgement'],
    ['is the new radarr version safe?', 'needs a diagnosis or judgement'],
    ['show me the error logs', 'needs a diagnosis or judgement'],
    ['sonarr', 'not a question'],
    ['the second one', 'not a question'],
    ['', 'empty'],
  ])('keeps gpt-5.2 for %j (%s)', (text, reason) => {
    expect(keepStrongModel(text)).toBe(reason);
  });

  it('keeps gpt-5.2 for long messages', () => {
    expect(keepStrongModel(`what ${'is going on '.repeat(40)}?`)).toBe('long message');
  });
});

describe('ChatModelRouter', () => {
  const inner = (model?: string) => ({
    processInput: vi.fn(async (args: ProcessInputArgs) => args.messages),
    processInputStep: vi.fn(() => (model ? { model } : {})),
  });

  it('does not ask the classifier when the rules keep gpt-5.2', async () => {
    const fake = inner(CHAT_CHEAP_MODEL);
    const log = vi.fn();
    const router = new ChatModelRouter(fake, log);
    const state = {};
    await router.processInput(inputArgs('yes, update radarr', state));
    expect(fake.processInput).not.toHaveBeenCalled();
    expect(await router.processInputStep(stepArgs(state))).toEqual({});
    expect(log).toHaveBeenCalledWith('chat.route', expect.objectContaining({ model: CHAT_STRONG_MODEL, by: 'rules' }));
  });

  it('gives the cheap model only the read-only tools', async () => {
    const fake = inner(CHAT_CHEAP_MODEL);
    const router = new ChatModelRouter(fake, vi.fn());
    const state = {};
    await router.processInput(inputArgs("what's pending?", state));
    expect(fake.processInput).toHaveBeenCalledOnce();
    const result = await router.processInputStep(stepArgs(state));
    expect(result).toEqual({ model: CHAT_CHEAP_MODEL, activeTools: READ_ONLY_CHAT_TOOLS });
    expect(READ_ONLY_CHAT_TOOLS).not.toContain('applyDockerUpdates');
    expect(READ_ONLY_CHAT_TOOLS).not.toContain('ignoreAgentAlerts');
  });

  it('stays on gpt-5.2 when the classifier takes too long', async () => {
    const slow = {
      processInput: vi.fn(() => new Promise<never>(() => {})),
      processInputStep: vi.fn(() => ({ model: CHAT_CHEAP_MODEL })),
    };
    const log = vi.fn();
    const router = new ChatModelRouter(slow, log, 20);
    const state = {};
    await router.processInput(inputArgs("what's pending?", state));
    expect(await router.processInputStep(stepArgs(state))).toEqual({});
    expect(log).toHaveBeenCalledWith('chat.route', expect.objectContaining({ abstained: 'timeout' }));
  });

  it('leaves the agent on gpt-5.2 when the classifier picks it or abstains', async () => {
    for (const model of [CHAT_STRONG_MODEL, undefined]) {
      const router = new ChatModelRouter(inner(model), vi.fn());
      const state = {};
      await router.processInput(inputArgs('which containers have updates?', state));
      expect(await router.processInputStep(stepArgs(state))).toEqual({});
    }
  });
});

describe('chatModelRouter with Mastra ModelSelectionProcessor', () => {
  function decisionModel(answer: () => unknown) {
    return {
      specificationVersion: 'v4' as const,
      provider: 'stub',
      modelId: 'stub-decider',
      supportedQuestionTypes: ['choice', 'score', 'boolean'] as const,
      doDecide: vi.fn(async () => ({ answers: { model: answer() }, warnings: [], usage: { inputTokens: 50, outputTokens: 1 } })),
    };
  }

  async function route(text: string, model: ReturnType<typeof decisionModel>) {
    const router = chatModelRouter(model as never);
    const state = {};
    await router.processInput(inputArgs(text, state));
    return router.processInputStep(stepArgs(state));
  }

  it('routes a confident read-only question to the cheap model with read-only tools', async () => {
    const model = decisionModel(() => ({ type: 'choice', choice: 'read-only', probabilities: { 'read-only': 0.95, 'act-or-diagnose': 0.05 } }));
    expect(await route("what's pending?", model)).toEqual({ model: CHAT_CHEAP_MODEL, activeTools: READ_ONLY_CHAT_TOOLS });
    expect(model.doDecide).toHaveBeenCalledOnce();
  });

  it('routes a plain question at the confidence seen in prod (0.72) to the cheap model', async () => {
    const model = decisionModel(() => ({ type: 'choice', choice: 'read-only', probabilities: { 'read-only': 0.72, 'act-or-diagnose': 0.28 } }));
    expect(await route('which containers have updates?', model)).toEqual({ model: CHAT_CHEAP_MODEL, activeTools: READ_ONLY_CHAT_TOOLS });
  });

  it('stays on gpt-5.2 below the confidence threshold', async () => {
    const model = decisionModel(() => ({ type: 'choice', choice: 'read-only', probabilities: { 'read-only': 0.6, 'act-or-diagnose': 0.4 } }));
    expect(await route("what's pending?", model)).toEqual({});
  });

  it('stays on gpt-5.2 when the decision model returns no probabilities', async () => {
    const model = decisionModel(() => ({ type: 'choice', choice: 'read-only' }));
    expect(await route("what's pending?", model)).toEqual({});
  });

  it('stays on gpt-5.2 when the classifier picks act-or-diagnose', async () => {
    const model = decisionModel(() => ({ type: 'choice', choice: 'act-or-diagnose', probabilities: { 'read-only': 0.1, 'act-or-diagnose': 0.9 } }));
    expect(await route('what happened to radarr?', model)).toEqual({});
  });

  it('stays on gpt-5.2 when the classifier call fails', async () => {
    const model = decisionModel(() => {
      throw new Error('decisions endpoint unavailable');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await route("what's pending?", model)).toEqual({});
  });

  it('never calls the classifier for a confirmation', async () => {
    const model = decisionModel(() => ({ type: 'choice', choice: 'read-only', probabilities: { 'read-only': 1, 'act-or-diagnose': 0 } }));
    expect(await route('yes', model)).toEqual({});
    expect(model.doDecide).not.toHaveBeenCalled();
  });
});

describe('chat cost limits (TokenCostControl on DuckDB metrics)', () => {
  let duck: DuckDBStore;

  beforeEach(async () => {
    duck = new DuckDBStore({ path: ':memory:' });
    await duck.observability.init();
  });
  afterEach(async () => {
    await duck.close();
  });

  /** One model call's token metrics, as Mastra's exporter records them. */
  async function spend(usd: number, ids: { resourceId?: string; traceId?: string }, at = new Date()) {
    const base = { timestamp: at, entityType: 'agent', entityName: 'dockerManagerAgent', provider: 'openai', model: 'gpt-5.2', costUnit: 'USD', labels: {}, ...ids };
    await duck.observability.batchCreateMetrics({
      metrics: [
        { ...base, metricId: randomUUID(), name: 'mastra_model_total_input_tokens', value: 1000, estimatedCost: usd / 2 },
        { ...base, metricId: randomUUID(), name: 'mastra_model_total_output_tokens', value: 100, estimatedCost: usd / 2 },
      ] as never,
    });
  }

  function registered(control: TokenCostControl) {
    const fakeMastra = {
      getStorage: () => ({ stores: { observability: duck.observability } }),
      getLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }),
    };
    control.__registerMastra(fakeMastra as unknown as Mastra);
    return control;
  }

  function step(traceId: string) {
    const requestContext = new RequestContext();
    requestContext.set('mastra__resourceId', 'discord');
    const abort = vi.fn();
    const args = stepArgs({}, { requestContext, tracing: { currentSpan: { traceId } } } as never);
    (args as unknown as { abort: typeof abort }).abort = abort;
    return { args, abort };
  }

  it('stops a message that has cost more than the per-message limit', async () => {
    const [perTurn] = chatCostControls().map(registered);
    await spend(0.6, { resourceId: 'discord', traceId: 'trace-1' });
    const { args, abort } = step('trace-1');
    await perTurn!.processInputStep(args);
    expect(abort).toHaveBeenCalledWith(expect.stringContaining('chat turn cost limit'), expect.objectContaining({ retry: false, metadata: expect.objectContaining({ scope: 'run', maxCost: 0.5 }) }));
  });

  it('lets a cheap message through and only counts its own trace', async () => {
    const [perTurn] = chatCostControls().map(registered);
    await spend(0.6, { resourceId: 'discord', traceId: 'other-trace' });
    await spend(0.01, { resourceId: 'discord', traceId: 'trace-2' });
    const { args, abort } = step('trace-2');
    await perTurn!.processInputStep(args);
    expect(abort).not.toHaveBeenCalled();
  });

  it('blocks chat once the channel has spent its 24-hour budget', async () => {
    const [, daily] = chatCostControls().map(registered);
    for (let i = 0; i < 5; i++) await spend(0.45, { resourceId: 'discord', traceId: `t${i}` });
    const { args, abort } = step('new-trace');
    await daily!.processInputStep(args);
    expect(abort).toHaveBeenCalledWith(expect.stringContaining('chat daily cost limit'), expect.objectContaining({ metadata: expect.objectContaining({ scope: 'resource', maxCost: 2 }) }));
  });

  it('ignores spend older than 24 hours and other resources', async () => {
    const [, daily] = chatCostControls().map(registered);
    await spend(5, { resourceId: 'discord', traceId: 'old' }, new Date(Date.now() - 25 * 60 * 60 * 1000));
    await spend(5, { resourceId: 'studio-playground', traceId: 'studio' });
    const { args, abort } = step('new-trace');
    await daily!.processInputStep(args);
    expect(abort).not.toHaveBeenCalled();
  });

  it('warns in Discord once at 80% of the daily budget', async () => {
    resetChatBudgetAlerts();
    const posts = mockFetch([{ match: /\/channels\/test-channel\/messages/, respond: () => json({ id: 'm1' }) }]);
    const [, daily] = chatCostControls().map(registered);
    await spend(1.7, { resourceId: 'discord', traceId: 'a' });
    for (const trace of ['b', 'c']) {
      const { args, abort } = step(trace);
      await daily!.processInputStep(args);
      expect(abort).not.toHaveBeenCalled();
    }
    expect(posts).toHaveLength(1);
    expect(String(posts[0]!.body)).toContain('Chat budget');
  });

  it('honours CHAT_DAILY_BUDGET_USD', async () => {
    vi.stubEnv('CHAT_DAILY_BUDGET_USD', '10');
    const [, daily] = chatCostControls().map(registered);
    for (let i = 0; i < 5; i++) await spend(0.45, { resourceId: 'discord', traceId: `t${i}` });
    const { args, abort } = step('new-trace');
    await daily!.processInputStep(args);
    expect(abort).not.toHaveBeenCalled();
  });
});

describe('budgetReply', () => {
  it('explains a per-message stop', () => {
    const text = budgetReply({ processorId: 'token-cost-control', metadata: { scope: 'run', maxCost: 0.5, usage: { estimatedCost: 0.62 } } });
    expect(text).toContain('~$0.62');
    expect(text).toContain('$0.50 limit for one message');
  });

  it('explains the daily stop and what still works', () => {
    const text = budgetReply({ processorId: 'token-cost-control', metadata: { scope: 'resource', maxCost: 2, usage: { estimatedCost: 2.1 } } });
    expect(text).toContain('Chat budget used');
    expect(text).toContain('Slash commands');
    expect(text).toContain('CHAT_DAILY_BUDGET_USD');
  });

  it('says nothing for other tripwires or none', () => {
    expect(budgetReply(undefined)).toBeUndefined();
    expect(budgetReply({ processorId: 'moderation' })).toBeUndefined();
  });
});

describe('onChatBudgetViolation', () => {
  it('only logs a hard stop (the reply already tells the owner)', async () => {
    resetChatBudgetAlerts();
    // The global fetch stub throws: a post here would fail the test via the log, not silently.
    const posts = mockFetch([]);
    await onChatBudgetViolation({ processorId: 'token-cost-control', message: 'x', detail: { threshold: 'hard', scope: 'resource', usage: { estimatedCost: 2.1 }, maxCost: 2 } });
    expect(posts).toHaveLength(0);
  });
});

describe('chatInputProcessors', () => {
  it('puts the limits before the router, and CHAT_MODEL_ROUTING=off removes the router', () => {
    expect(chatInputProcessors().map((p) => p.id)).toEqual(['token-cost-control', 'token-cost-control', 'chat-model-router']);
    vi.stubEnv('CHAT_MODEL_ROUTING', 'off');
    expect(chatInputProcessors().map((p) => p.id)).toEqual(['token-cost-control', 'token-cost-control']);
  });
});

describe('observabilityDbPath', () => {
  it('puts the DuckDB file next to the LibSQL file', () => {
    expect(observabilityDbPath({}, 'file:/data/mastra.db').replace(/\\/g, '/')).toMatch(/\/data\/mastra-observability\.duckdb$/);
  });
  it('stays in memory for an in-memory LibSQL database, and honours OBSERVABILITY_DB_PATH', () => {
    expect(observabilityDbPath({}, 'file::memory:')).toBe(':memory:');
    expect(observabilityDbPath({ OBSERVABILITY_DB_PATH: '/x/obs.duckdb' }, 'file:/data/mastra.db')).toBe('/x/obs.duckdb');
  });
});
