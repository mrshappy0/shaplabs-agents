/**
 * Ignores and home notes (src/autonomy/ignores.ts), and the chat tools that
 * change them, which only approvers may use.
 */
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activeIgnores,
  addHomeNote,
  addIgnore,
  findIgnore,
  homeNoteLines,
  isIgnored,
  patternMatches,
  removeHomeNote,
  removeIgnore,
} from '../../src/autonomy/ignores';
import { agentStatePath, readStore, updateStore } from '../../src/autonomy/state';
import { fallbackReply } from '../../src/server/discord-channel';
import { skipWatchReason } from '../../src/autonomy/watchdog';
import {
  addAgentHomeNote,
  DISCORD_USER_ID_KEY,
  ignoreAgentAlerts,
  listAgentAlerts,
  stopIgnoringAgentAlerts,
} from '../../src/mastra/tools/agent-chat-tools';

const now = new Date('2026-12-08T12:00:00Z');

/** What the Discord gateway passes: a request context holding the author's id. */
const asUser = (id?: string) => ({ requestContext: { get: (k: string) => (k === DISCORD_USER_ID_KEY ? id : undefined) } });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (tool: { execute?: (...args: any[]) => any }, input: unknown, ctx: unknown) => tool.execute!(input, ctx);

beforeEach(() => rmSync(agentStatePath(), { force: true }));
afterEach(() => {
  rmSync(agentStatePath(), { force: true });
  delete process.env.DISCORD_APPROVER_IDS;
});

describe('ignore patterns', () => {
  it('match the whole id or title, case ignored, with * as a wildcard', () => {
    expect(patternMatches('battery:sensor.t6_pro_*', 'battery:sensor.t6_pro_z_wave_programmable_thermostat_battery_level')).toBe(true);
    expect(patternMatches('night:lock.ratgdo32_b1e6a4_lock_remotes:*', 'night:lock.ratgdo32_b1e6a4_lock_remotes:2026-12-03T19:12:12+00:00')).toBe(true);
    expect(patternMatches('CONTAINER:code', 'container:code')).toBe(true);
    // Whole match: "code" doesn't cover "vscode" or "container:code-server".
    expect(patternMatches('code', 'vscode')).toBe(false);
    expect(patternMatches('container:code', 'container:code-server')).toBe(false);
    // Regex characters are literal.
    expect(patternMatches('a.b', 'axb')).toBe(false);
  });

  it('apply to their agent, or to every agent with "all"', () => {
    addIgnore({ agent: 'ha-experiment', pattern: 'battery:*', reason: 'r' }, now);
    const ignores = activeIgnores(readStore(), now);
    expect(findIgnore(ignores, 'ha-experiment', ['battery:sensor.x'])).toBeDefined();
    expect(findIgnore(ignores, 'tower-sentinel', ['battery:sensor.x'])).toBeUndefined();
    addIgnore({ agent: 'all', pattern: '*smart*', reason: 'r' }, now);
    expect(isIgnored('tower-sentinel', ['x', 'Disk SMART warning'], now)).toBeDefined();
  });
});

describe('addIgnore / removeIgnore', () => {
  it('refuses a pattern that would ignore everything, an unknown agent and a past end time', () => {
    expect(() => addIgnore({ agent: 'all', pattern: ' * ', reason: 'r' }, now)).toThrow(/ignore everything/);
    expect(() => addIgnore({ agent: 'nope', pattern: 'x', reason: 'r' }, now)).toThrow(/Unknown agent/);
    expect(() => addIgnore({ agent: 'all', pattern: 'x', reason: 'r', until: '2026-12-01T00:00:00Z' }, now)).toThrow(/past/);
    expect(readStore().ignores ?? []).toEqual([]);
  });

  it('updates an existing ignore instead of adding a duplicate', () => {
    const a = addIgnore({ agent: 'ha-experiment', pattern: 'battery:x', reason: 'first' }, now);
    const b = addIgnore({ agent: 'ha-experiment', pattern: 'BATTERY:X', reason: 'second' }, now);
    expect(b.id).toBe(a.id);
    expect(readStore().ignores).toHaveLength(1);
    expect(readStore().ignores![0].reason).toBe('second');
  });

  it('stops applying at its end time', () => {
    addIgnore({ agent: 'all', pattern: 'x', reason: 'r', until: '2026-12-15T00:00:00Z' }, now);
    expect(isIgnored('tower-sentinel', ['x'], now)).toBeDefined();
    expect(isIgnored('tower-sentinel', ['x'], new Date('2026-12-16T00:00:00Z'))).toBeUndefined();
  });

  it('removes by id or by pattern', () => {
    const a = addIgnore({ agent: 'all', pattern: 'x', reason: 'r' }, now);
    addIgnore({ agent: 'all', pattern: 'y', reason: 'r' }, now);
    expect(removeIgnore(a.id).map((i) => i.pattern)).toEqual(['x']);
    expect(removeIgnore('Y').map((i) => i.pattern)).toEqual(['y']);
    expect(removeIgnore('z')).toEqual([]);
  });
});

describe('home notes', () => {
  it('are listed for the brain prompts and can be removed', () => {
    expect(homeNoteLines()).toEqual([]);
    const n = addHomeNote({ text: 'The garage remotes are only locked on vacation.' }, now);
    expect(homeNoteLines().join('\n')).toMatch(/notes about the home[\s\S]*only locked on vacation/);
    expect(removeHomeNote(n.id)?.text).toMatch(/vacation/);
    expect(homeNoteLines()).toEqual([]);
  });
});

describe('post-update watchdog skips', () => {
  it('a container that was stopped before its update, and an ignored one', () => {
    expect(skipWatchReason({ container: 'code', wasRunning: false }, now)).toMatch(/stopped before/);
    expect(skipWatchReason({ container: 'radarr', wasRunning: true }, now)).toBeNull();
    // Unknown (older callers): watch it.
    expect(skipWatchReason({ container: 'radarr' }, now)).toBeNull();
    addIgnore({ agent: 'post-update-watchdog', pattern: 'container:radarr', reason: 'r' }, now);
    expect(skipWatchReason({ container: 'radarr', wasRunning: true }, now)).toMatch(/ignored/);
  });
});

describe('chat tools', () => {
  it('let an approver ignore something, list it and undo it', async () => {
    process.env.DISCORD_APPROVER_IDS = 'owner-1, owner-2';
    const added = await run(ignoreAgentAlerts, { agent: 'ha-experiment', pattern: 'battery:sensor.t6_pro_*', reason: 'hardwired', until: null }, asUser('owner-2'));
    expect(added).toMatchObject({ ok: true });
    expect(readStore().ignores![0]).toMatchObject({ pattern: 'battery:sensor.t6_pro_*', by: 'owner-2' });

    const listed = await run(listAgentAlerts, {}, asUser('someone'));
    expect(listed.text).toMatch(/Ignoring:\n- i1: `battery:sensor.t6_pro_\*`/);

    expect(await run(stopIgnoringAgentAlerts, { idOrPattern: 'i1' }, asUser('owner-1'))).toMatchObject({ ok: true });
    expect(readStore().ignores).toEqual([]);
  });

  it('refuse anyone who is not an approver, and a call with no Discord user', async () => {
    process.env.DISCORD_APPROVER_IDS = 'owner-1';
    expect(await run(ignoreAgentAlerts, { agent: 'all', pattern: 'x', reason: 'r', until: null }, asUser('stranger'))).toMatchObject({ ok: false });
    expect(await run(ignoreAgentAlerts, { agent: 'all', pattern: 'x', reason: 'r', until: null }, undefined)).toMatchObject({ ok: false });
    expect(await run(addAgentHomeNote, { text: 'n' }, asUser('stranger'))).toMatchObject({ ok: false });
    expect(readStore().ignores ?? []).toEqual([]);
    expect(readStore().homeNotes ?? []).toEqual([]);
  });

  it('say which open findings an ignore covers, and warn when it covers none', async () => {
    const lockId = 'night:lock.ratgdo32_b1e6a4_lock_remotes:2026-12-03T19:12:12.692314+00:00';
    updateStore((s) => {
      s.monitors['ha-experiment'] = {
        memory: {},
        seen: { [lockId]: { firstAt: now.toISOString(), handledAt: now.toISOString(), title: 'Garage Door Lock remotes has been unlocked for 107 h at night' } },
      };
    });
    // The pattern the agent guessed on Dec 8: "garage" is only in the title, and the title doesn't start with "night:".
    const guess = await run(ignoreAgentAlerts, { agent: 'all', pattern: 'night:*garage*remote*:*', reason: 'r', until: null }, asUser('o'));
    expect(guess.message).toMatch(/WARNING: it matches no open finding[\s\S]*night:lock\.ratgdo32_b1e6a4_lock_remotes/);

    const right = await run(ignoreAgentAlerts, { agent: 'ha-experiment', pattern: 'night:lock.ratgdo32_b1e6a4_lock_remotes:*', reason: 'r', until: null }, asUser('o'));
    expect(right.message).toMatch(/covers 1 open finding/);

    const container = await run(ignoreAgentAlerts, { agent: 'post-update-watchdog', pattern: 'container:code', reason: 'r', until: null }, asUser('o'));
    expect(container.message).toMatch(/future updates/);
  });

  it('report a bad request instead of throwing', async () => {
    expect(await run(ignoreAgentAlerts, { agent: 'all', pattern: '*', reason: 'r', until: null }, asUser('anyone'))).toMatchObject({
      ok: false,
      message: expect.stringMatching(/ignore everything/),
    });
  });
});

describe('chat reply when the agent runs out of steps', () => {
  it('lists what the tools did instead of staying silent', () => {
    const tr = (toolName: string, result: unknown) => ({ payload: { toolName, result } });
    const text = fallbackReply({
      steps: [
        { toolResults: [tr('ignoreAgentAlerts', { ok: true, message: 'Ignoring i1: `battery:*thermostat*`' })] },
        { toolResults: [tr('listAgentAlerts', { text: 'Ignoring:\n- i1' }), tr('checkDockerUpdates', { report: {} })] },
      ],
    });
    expect(text).toBe(
      'I ran out of steps before I could answer. What I did:\n' +
        '• ignoreAgentAlerts: Ignoring i1: `battery:*thermostat*`\n' +
        '• listAgentAlerts: Ignoring:\n' +
        '• checkDockerUpdates: done',
    );
    expect(fallbackReply({ steps: [] })).toMatch(/couldn't come up with an answer/);
  });
});
