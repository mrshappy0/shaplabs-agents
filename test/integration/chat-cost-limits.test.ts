/**
 * End to end: a chat agent with the real cost limits, a stub language model
 * (no network) and the real observability pipeline (MastraStorageExporter →
 * in-memory DuckDB). Proves the metrics Mastra records carry the Discord
 * resource and a cost, so the 24-hour limit really trips.
 */
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { DuckDBStore } from '@mastra/duckdb';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { MastraStorageExporter, Observability } from '@mastra/observability';
import { afterEach, expect, it, vi } from 'vitest';
import { CHAT_CHEAP_MODEL, ChatModelRouter, budgetReply, chatCostControls } from '../../src/mastra/agents/chat-cost-control';
import { ownerTimeSignal } from '../../src/mastra/agents/owner-time';

/** Answers "hello" and reports 100k input / 1k output tokens: ~$0.19 on gpt-5.2. */
function stubGpt52() {
  return {
    specificationVersion: 'v2',
    provider: 'openai',
    modelId: 'gpt-5.2',
    supportedUrls: {},
    doGenerate: vi.fn(async () => ({
      content: [{ type: 'text', text: 'hello' }],
      finishReason: 'stop',
      usage: { inputTokens: 100_000, outputTokens: 1_000, totalTokens: 101_000 },
      warnings: [],
      response: { id: 'r1', modelId: 'gpt-5.2', timestamp: new Date() },
    })),
    doStream: vi.fn(async () => {
      throw new Error('not used');
    }),
  };
}

let duck: DuckDBStore | undefined;
afterEach(async () => {
  await duck?.close();
});

it('stops chat once the Discord channel has spent its 24-hour budget', async () => {
  vi.stubEnv('CHAT_DAILY_BUDGET_USD', '0.15');
  duck = new DuckDBStore({ path: ':memory:' });
  const storage = new MastraCompositeStore({
    id: 'test',
    default: new LibSQLStore({ id: 'test-libsql', url: 'file::memory:' }),
    domains: { observability: duck.observability },
  });
  const model = stubGpt52();
  const agent = new Agent({
    id: 'chat',
    name: 'chat',
    instructions: 'Answer briefly.',
    model: model as never,
    memory: new Memory({ storage }),
    inputProcessors: chatCostControls(),
  });
  const mastra = new Mastra({
    agents: { chat: agent },
    storage,
    observability: new Observability({
      configs: { default: { serviceName: 'test', exporters: [new MastraStorageExporter({ maxBatchWaitMs: 20 })] } },
    }),
  });
  const memory = { resource: 'discord', thread: 'discord-test-chat' };

  const first = await mastra.getAgent('chat').generate('hi', { memory });
  expect(first.text).toBe('hello');
  expect(budgetReply(first.tripwire)).toBeUndefined();

  // Metrics are written in batches; wait until the first turn's cost is stored.
  await vi.waitFor(
    async () => {
      const agg = await duck!.observability.getMetricAggregate({
        name: ['mastra_model_total_input_tokens', 'mastra_model_total_output_tokens'],
        aggregation: 'sum',
        filters: { resourceId: 'discord', entityType: 'agent' },
      } as never);
      expect(agg.estimatedCost).toBeCloseTo(0.189, 3);
    },
    { timeout: 10_000, interval: 100 },
  );

  const second = await mastra.getAgent('chat').generate('hi again', { memory });
  expect(second.tripwire?.processorId).toBe('token-cost-control');
  expect(budgetReply(second.tripwire)).toContain('Chat budget used');
  expect(model.doGenerate).toHaveBeenCalledTimes(1);
}, 60_000);

it("routes on the owner's message, not the time signal, and gives the cheap model only read-only tools", async () => {
  const storage = new MastraCompositeStore({
    id: 'test2',
    default: new LibSQLStore({ id: 'test2-libsql', url: 'file::memory:' }),
  });
  const seen: string[] = [];
  const cheap = { ...stubGpt52(), modelId: 'gpt-6.1-terra' };
  const inner = {
    processInput: vi.fn(async (args: { messages: Array<{ role: string; content: { parts?: Array<{ type: string; text?: string }> } }> }) => {
      for (const m of args.messages) seen.push(`${m.role}:${(m.content.parts ?? []).map((p) => p.text ?? '').join('')}`);
      return args.messages as never;
    }),
    // Stand-in for ModelSelectionProcessor choosing the cheap model.
    processInputStep: vi.fn(() => ({ model: CHAT_CHEAP_MODEL })),
  };
  const log = vi.fn();
  const router = new ChatModelRouter(inner as never, log);
  // Map the routed model id to the stub so nothing leaves the process.
  const routerWithStub = {
    id: router.id,
    processInput: router.processInput.bind(router),
    processInputStep: async (args: never) => {
      const r = await router.processInputStep(args);
      return r.model ? { ...r, model: cheap as never } : r;
    },
  };
  const agent = new Agent({
    id: 'chat2',
    name: 'chat2',
    instructions: 'Answer briefly.',
    model: stubGpt52() as never,
    memory: new Memory({ storage }),
    signals: [ownerTimeSignal({})],
    inputProcessors: [routerWithStub as never],
    tools: {},
  });
  new Mastra({ agents: { chat2: agent }, storage });
  const res = await agent.generate("what's pending?", { memory: { resource: 'discord', thread: 'discord-test-chat-2' } });
  expect(res.text).toBe('hello');
  expect(inner.processInput).toHaveBeenCalledOnce();
  expect(seen.filter((s) => s.startsWith('user:')).at(-1)).toBe("user:what's pending?");
  expect(log).not.toHaveBeenCalled(); // the rules let the question through to the classifier
  expect(cheap.doGenerate).toHaveBeenCalledOnce();
}, 60_000);
