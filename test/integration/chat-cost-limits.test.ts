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
import { budgetReply, chatCostControls } from '../../src/mastra/agents/chat-cost-control';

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
