/**
 * Chat tools for the monitor agents: see what they're reporting, tell them to
 * ignore something, and give them notes about the home. Used by the chat
 * agent (dockerManagerAgent) in the Discord channel.
 *
 * Changing ignores or notes is limited to DISCORD_APPROVER_IDS, like the
 * update buttons: otherwise anyone in the channel could silence an alert. The
 * Discord gateway puts the author's user id in the request context.
 */
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { AGENT_IDS, AGENTS } from '../../autonomy/config';
import {
  activeIgnores,
  addHomeNote,
  addIgnore,
  describeIgnore,
  findIgnore,
  removeHomeNote,
  removeIgnore,
  type Ignore,
} from '../../autonomy/ignores';
import { readStore } from '../../autonomy/state';
import { refreshPresence } from '../../autonomy/presence';
import { isApproverId } from '../../utils/discord-approvers';

/** Request context key the Discord gateway sets to the message author's id. */
export const DISCORD_USER_ID_KEY = 'discord-user-id';

function caller(context: unknown): { userId?: string; allowed: boolean } {
  const rc = (context as { requestContext?: { get?: (k: string) => unknown } } | undefined)?.requestContext;
  const raw = rc?.get?.(DISCORD_USER_ID_KEY);
  const userId = typeof raw === 'string' ? raw : undefined;
  return { userId, allowed: isApproverId(userId) };
}

const NOT_ALLOWED = 'Only the approvers in DISCORD_APPROVER_IDS can change what the agents ignore or remember.';

/**
 * Which open findings a new ignore covers. A pattern that covers nothing open
 * is usually a guess at the id format (e.g. "night:*garage*" for
 * night:lock.ratgdo32_..._lock_remotes:...), so say so and list the open ids.
 */
export function coverage(ignore: Ignore): string {
  const store = readStore();
  const open = AGENT_IDS.flatMap((agent) =>
    Object.entries(store.monitors[agent]?.seen ?? {}).map(([id, f]) => ({ agent, id, title: f.title, aliases: f.aliases ?? [] })),
  );
  const hits = open.filter((f) => findIgnore([ignore], f.agent, [f.id, f.title, ...f.aliases]));
  if (hits.length) return `It covers ${hits.length} open finding(s): ${hits.map((f) => `\`${f.id}\``).join(', ')}.`;
  if (/^container:/i.test(ignore.pattern)) return 'It applies to future updates of that container and to reminders that it is off.';
  const ids = open.map((f) => `\`${f.id}\` (${f.title})`).slice(0, 15);
  return (
    'WARNING: it matches no open finding, so it may never match. Check the pattern against these open ids ' +
    `and replace it if it was meant for one of them: ${ids.join('; ') || 'none open right now'}.`
  );
}

const agentEnum =z.enum(['all', ...AGENT_IDS] as [string, ...string[]]);

export const listAgentAlerts = createTool({
  id: 'list-agent-alerts',
  description:
    'Show what the monitor agents currently see: open findings per agent (with their exact ids, ' +
    'for ignore patterns), containers being watched after an update, active ignores and home notes. ' +
    'Read only.',
  inputSchema: z.object({}),
  outputSchema: z.object({ text: z.string() }),
  execute: async () => {
    const store = readStore();
    const lines: string[] = [];
    for (const id of AGENT_IDS) {
      const seen = Object.entries(store.monitors[id]?.seen ?? {});
      if (seen.length === 0) continue;
      lines.push(`${AGENTS[id].label} (${id}):`);
      for (const [fid, f] of seen) lines.push(`- id \`${fid}\`: ${f.title} (since ${f.firstAt.slice(0, 16)})`);
    }
    const watches = Object.keys(store.watches);
    if (watches.length) lines.push(`Post-update watchdog is watching: ${watches.join(', ')}`);
    const ignores = activeIgnores(store);
    lines.push(ignores.length ? 'Ignoring:' : 'Ignoring nothing.', ...ignores.map((i) => `- ${describeIgnore(i)}`));
    const notes = store.homeNotes ?? [];
    lines.push(notes.length ? 'Home notes:' : 'No home notes.', ...notes.map((n) => `- ${n.id}: ${n.text}`));
    return { text: lines.join('\n') || 'Nothing open.' };
  },
});

export const ignoreAgentAlerts = createTool({
  id: 'ignore-agent-alerts',
  description:
    'Stop the monitor agents from alerting about something. The pattern is matched against the ' +
    "finding's id and title, case ignored, with * as a wildcard, and must match the whole id or title. " +
    'Id formats: battery:<entity_id>, night:<entity_id>:* (unlocked / open at night), ' +
    'unavailable:<entity_id>, notification:*<text>*, fcp:*<text>*, container:<name> (post-update watchdog: updates, and reminders that it is off). ' +
    'For Home Assistant the entity\'s friendly name also works in place of <entity_id>. ' +
    'Use list-agent-alerts to see exact ids. Prefer a narrow pattern. Leave until empty unless the owner gave an end time.',
  inputSchema: z.object({
    agent: agentEnum.describe('The agent to quiet, or "all".'),
    pattern: z.string().describe('What to ignore, e.g. battery:sensor.t6_pro_*'),
    reason: z.string().describe("Why, in the owner's words."),
    until: z.string().nullable().describe('ISO 8601 time the ignore ends, or null for until removed.'),
  }),
  outputSchema: z.object({ ok: z.boolean(), message: z.string() }),
  execute: async (input, context) => {
    const who = caller(context);
    if (!who.allowed) return { ok: false, message: NOT_ALLOWED };
    try {
      const ignore = addIgnore({ ...input, until: input.until ?? undefined, by: who.userId });
      refreshPresence();
      return { ok: true, message: `Ignoring ${describeIgnore(ignore)}. ${coverage(ignore)}` };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  },
});

export const stopIgnoringAgentAlerts = createTool({
  id: 'stop-ignoring-agent-alerts',
  description: 'Remove an ignore, by its id (e.g. i3) or its exact pattern. The agents alert about it again.',
  inputSchema: z.object({ idOrPattern: z.string() }),
  outputSchema: z.object({ ok: z.boolean(), message: z.string() }),
  execute: async ({ idOrPattern }, context) => {
    if (!caller(context).allowed) return { ok: false, message: NOT_ALLOWED };
    const gone = removeIgnore(idOrPattern);
    if (gone.length) refreshPresence();
    return gone.length
      ? { ok: true, message: `Removed: ${gone.map(describeIgnore).join('; ')}` }
      : { ok: false, message: `No ignore matches "${idOrPattern}".` };
  },
});

export const addAgentHomeNote = createTool({
  id: 'add-agent-home-note',
  description:
    'Save a note about the home that every monitor agent keeps in mind when deciding whether to alert ' +
    '(e.g. "the garage remotes are only locked when we are on vacation"). A note informs; it does not ' +
    'silence anything. One fact per note, in plain words.',
  inputSchema: z.object({ text: z.string() }),
  outputSchema: z.object({ ok: z.boolean(), message: z.string() }),
  execute: async ({ text }, context) => {
    const who = caller(context);
    if (!who.allowed) return { ok: false, message: NOT_ALLOWED };
    try {
      const note = addHomeNote({ text, by: who.userId });
      return { ok: true, message: `Saved note ${note.id}: ${note.text}` };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  },
});

export const removeAgentHomeNote = createTool({
  id: 'remove-agent-home-note',
  description: 'Delete a home note by its id (e.g. n2).',
  inputSchema: z.object({ id: z.string() }),
  outputSchema: z.object({ ok: z.boolean(), message: z.string() }),
  execute: async ({ id }, context) => {
    if (!caller(context).allowed) return { ok: false, message: NOT_ALLOWED };
    const gone = removeHomeNote(id);
    return gone ? { ok: true, message: `Removed note ${gone.id}: ${gone.text}` } : { ok: false, message: `No note "${id}".` };
  },
});
