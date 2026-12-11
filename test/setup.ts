/**
 * Global test setup — runs before every test file is imported.
 *
 * - Points storage and the pending-approval store at throwaway locations so
 *   tests never touch a real mastra.db / discord-pending.json.
 * - Sets fake credentials so code paths that require env vars are exercised.
 * - Replaces global fetch with a stub that fails loudly, so no test can
 *   accidentally hit Discord, Unraid, a registry or OpenAI. Tests that need
 *   HTTP install their own mock via `mockFetch()` from ./helpers/fetch-mock.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, vi } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'mastra-test-'));

process.env.DATABASE_URL = 'file::memory:';
process.env.DISCORD_PENDING_PATH = join(dir, 'discord-pending.json');
process.env.UNRAID_API_URL = 'http://unraid.test/graphql';
process.env.UNRAID_API_KEY = 'test-unraid-key';
process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
process.env.DISCORD_APP_ID = 'test-app-id';
process.env.DISCORD_CHANNEL_ID = 'test-channel';
process.env.OPENAI_API_KEY = 'sk-test-not-real';
// No Discord Gateway connection from tests (Mastra Channels would open one).
process.env.DISCORD_GATEWAY = 'off';
// Event-driven agents: no real wake schedules or presence posts unless a test opts in.
process.env.AGENT_STATE_PATH = join(dir, 'agent-state.json');
process.env.AGENT_RUNS_LOG_PATH = join(dir, 'logs', 'agent-runs.log');
process.env.AGENT_WAKES = 'off';
process.env.AGENT_PRESENCE = 'off';
delete process.env.DOCKERHUB_USERNAME;
delete process.env.DOCKERHUB_TOKEN;
delete process.env.GITHUB_TOKEN;

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      throw new Error(`Unexpected network call in test: ${String(input)}`);
    }),
  );
});
