/**
 * Agent time budgets (src/mastra/agents/timeouts.ts) and the reply the chat
 * posts when a run fails instead of answering.
 */
import { describe, expect, it } from 'vitest';
import { MastraTimeoutError } from '@mastra/core/loop';
import { BRAIN_TIMEOUT, CHAT_TIMEOUT, SUMMARY_TIMEOUT, isAgentTimeout } from '../../src/mastra/agents/timeouts';
import { chatErrorReply } from '../../src/server/discord-channel';

describe('agent timeouts', () => {
  it('never puts a run-level deadline on chat, whose tools can apply updates for minutes', () => {
    expect(CHAT_TIMEOUT.totalMs).toBeUndefined();
    expect(CHAT_TIMEOUT.stepMs).toBeGreaterThan(0);
  });

  it('gives tool-less calls a run deadline at least as long as one model call', () => {
    for (const t of [BRAIN_TIMEOUT, SUMMARY_TIMEOUT]) {
      expect(t.totalMs).toBeGreaterThanOrEqual(t.stepMs!);
    }
  });

  it('recognises Mastra timeout errors only', () => {
    expect(isAgentTimeout(new MastraTimeoutError({ timeoutType: 'step', timeoutMs: 120_000 }))).toBe(true);
    expect(isAgentTimeout(new Error('boom'))).toBe(false);
    expect(isAgentTimeout(undefined)).toBe(false);
  });
});

describe('chatErrorReply', () => {
  it('says the model was too slow on a timeout', () => {
    const reply = chatErrorReply(new MastraTimeoutError({ timeoutType: 'step', timeoutMs: 120_000 }));
    expect(reply).toMatch(/took too long/);
  });

  it('gives a general apology for any other failure', () => {
    expect(chatErrorReply(new Error('provider 500'))).toMatch(/something went wrong/);
  });
});
