import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimeSignalProvider } from '@mastra/core/signals';
import { DEFAULT_OWNER_TIME_ZONE, ownerTimeSignal, ownerTimeZone } from '../../src/mastra/agents/owner-time';
import { dockerManagerAgent } from '../../src/mastra/agents/docker-manager-agent';
import { dockerClassifierAgent } from '../../src/mastra/agents/docker-classifier-agent';
import { watchdogAgent } from '../../src/mastra/agents/watchdog-agent';
import { monitorAgent } from '../../src/mastra/agents/monitor-agent';

/** The `<current-time>` state processor inside a provider; no model, no memory. */
interface TimeProcessor {
  timeZones: readonly string[];
  computeStateSignal(args: { messages: unknown[]; contextWindow: { hasSnapshot: boolean } }):
    | { tagName: string; mode: string; contents: string }
    | undefined;
}
const processorOf = (p: TimeSignalProvider) => p.getInputProcessors()[0] as unknown as TimeProcessor;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ownerTimeZone', () => {
  it('defaults to America/Denver', () => {
    expect(ownerTimeZone({})).toBe('America/Denver');
    expect(ownerTimeZone({ OWNER_TIME_ZONE: '  ' })).toBe(DEFAULT_OWNER_TIME_ZONE);
  });

  it('uses OWNER_TIME_ZONE when it is a real zone', () => {
    expect(ownerTimeZone({ OWNER_TIME_ZONE: 'Europe/Berlin' })).toBe('Europe/Berlin');
  });

  it('falls back to the default, with a warning, for a zone that does not exist', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(ownerTimeZone({ OWNER_TIME_ZONE: 'Mars/Olympus_Mons' })).toBe(DEFAULT_OWNER_TIME_ZONE);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('ownerTimeSignal', () => {
  it("shows the time in the owner's zone", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T23:52:00Z')); // 16:52 in Denver (MST, UTC-7)
    const p = processorOf(ownerTimeSignal({}));
    expect(p.timeZones).toEqual(['America/Denver']);
    const signal = p.computeStateSignal({ messages: [], contextWindow: { hasSnapshot: false } });
    expect(signal?.tagName).toBe('current-time');
    expect(signal?.mode).toBe('snapshot');
    expect(signal?.contents).toContain('America/Denver');
    expect(signal?.contents).toMatch(/December 10, 2026/);
    expect(signal?.contents).toMatch(/4:52\sPM MST/);
  });

  it('ignores time zones sent with user messages', () => {
    const p = processorOf(ownerTimeSignal({}));
    const fromTokyo = { role: 'user', content: { format: 2, parts: [], metadata: { timeZone: 'Asia/Tokyo' } } };
    const signal = p.computeStateSignal({ messages: [fromTokyo], contextWindow: { hasSnapshot: false } });
    expect(signal?.contents).not.toContain('Asia/Tokyo');
  });
});

describe('agent wiring', () => {
  it('gives the chat agent (which has memory) the time signal', () => {
    const providers = dockerManagerAgent.listSignalProviders();
    const time = providers.filter((p) => p instanceof TimeSignalProvider);
    expect(time).toHaveLength(1);
    expect(processorOf(time[0] as TimeSignalProvider).timeZones).toEqual([ownerTimeZone()]);
  });

  it('leaves the memoryless agents without it (Mastra requires memory for state signals)', () => {
    for (const agent of [dockerClassifierAgent, watchdogAgent, monitorAgent]) {
      expect(agent.listSignalProviders().some((p) => p instanceof TimeSignalProvider)).toBe(false);
    }
  });
});
