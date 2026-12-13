/**
 * What the owner told the agents in Discord chat: things to ignore, and notes
 * about the home that the agents should keep in mind.
 *
 * Ignores are filters on findings, applied before the rules or the brain see
 * them: an ignored finding is never alerted. A pattern is matched (case
 * ignored, `*` = anything) against the whole finding id and title, e.g.
 *   battery:sensor.t6_pro_*            one battery sensor
 *   night:lock.ratgdo32_b1e6a4_lock_remotes:*   that lock, every night
 *   container:code                     the watchdog, for the code container
 * Home Assistant findings also match with the entity's friendly name in place
 * of its id, because that is what the owner says: night:*garage*remote*:*
 * An ignore lasts until it's removed, or until its `until` time.
 *
 * Home notes are plain sentences ("the garage remotes are only locked on
 * vacation") passed to every brain prompt. They inform; they don't filter.
 *
 * Both live in agent-state.json, so they survive deploys.
 */
import { AGENTS, isAgentId, type AgentId } from './config';
import { readStore, updateStore, type AgentStore } from './state';

export interface Ignore {
  id: string;
  /** One agent, or every agent. */
  agent: AgentId | 'all';
  pattern: string;
  /** Why, in the owner's words. Shown when listing. */
  reason: string;
  createdAt: string;
  /** ISO time it stops applying. Unset: until removed. */
  until?: string;
  /** Discord user id of whoever asked. */
  by?: string;
}

export interface HomeNote {
  id: string;
  text: string;
  createdAt: string;
  by?: string;
}

export const MAX_IGNORES = 100;
export const MAX_HOME_NOTES = 30;
export const MAX_NOTE_CHARS = 400;

function globRegex(pattern: string): RegExp {
  const body = pattern
    .trim()
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}$`, 'i');
}

export function patternMatches(pattern: string, value: string): boolean {
  return globRegex(pattern).test(value);
}

export function activeIgnores(store: AgentStore, now = new Date()): Ignore[] {
  return (store.ignores ?? []).filter((i) => !i.until || Date.parse(i.until) > now.getTime());
}

/** The ignore that covers this finding for this agent, if any. `keys` are the finding's id and title. */
export function findIgnore(ignores: Ignore[], agent: AgentId, keys: string[]): Ignore | undefined {
  return ignores.find((i) => (i.agent === 'all' || i.agent === agent) && keys.some((k) => patternMatches(i.pattern, k)));
}

export function isIgnored(agent: AgentId, keys: string[], now = new Date()): Ignore | undefined {
  return findIgnore(activeIgnores(readStore(), now), agent, keys);
}

const newId = (prefix: string, existing: Array<{ id: string }>) => {
  let n = existing.length + 1;
  while (existing.some((e) => e.id === `${prefix}${n}`)) n++;
  return `${prefix}${n}`;
};

export function addIgnore(
  input: { agent: string; pattern: string; reason: string; until?: string; by?: string },
  now = new Date(),
): Ignore {
  const pattern = input.pattern.trim();
  if (!pattern || pattern.replace(/\*/g, '').trim() === '') throw new Error('The pattern must name something; "*" alone would ignore everything.');
  if (pattern.length > 200) throw new Error('The pattern is too long (200 characters at most).');
  const agent = input.agent === 'all' ? 'all' : input.agent;
  if (agent !== 'all' && !isAgentId(agent)) throw new Error(`Unknown agent "${input.agent}".`);
  let until: string | undefined;
  if (input.until) {
    const t = Date.parse(input.until);
    if (!Number.isFinite(t)) throw new Error(`"${input.until}" is not a date.`);
    if (t <= now.getTime()) throw new Error('The end time is already past.');
    until = new Date(t).toISOString();
  }
  return updateStore((store) => {
    const list = (store.ignores = activeIgnores(store, now));
    const same = list.find((i) => i.agent === agent && i.pattern.toLowerCase() === pattern.toLowerCase());
    if (same) {
      same.reason = input.reason.slice(0, MAX_NOTE_CHARS);
      same.until = until;
      return same;
    }
    if (list.length >= MAX_IGNORES) throw new Error(`There are already ${MAX_IGNORES} ignores; remove some first.`);
    const ignore: Ignore = {
      id: newId('i', list),
      agent: agent as Ignore['agent'],
      pattern,
      reason: input.reason.slice(0, MAX_NOTE_CHARS),
      createdAt: now.toISOString(),
      until,
      by: input.by,
    };
    list.push(ignore);
    return ignore;
  });
}

/** Remove by id (e.g. "i3") or by exact pattern. Returns what was removed. */
export function removeIgnore(idOrPattern: string): Ignore[] {
  const key = idOrPattern.trim().toLowerCase();
  return updateStore((store) => {
    const list = store.ignores ?? [];
    const gone = list.filter((i) => i.id.toLowerCase() === key || i.pattern.toLowerCase() === key);
    store.ignores = list.filter((i) => !gone.includes(i));
    return gone;
  });
}

export function addHomeNote(input: { text: string; by?: string }, now = new Date()): HomeNote {
  const text = input.text.trim();
  if (!text) throw new Error('The note is empty.');
  if (text.length > MAX_NOTE_CHARS) throw new Error(`Notes are ${MAX_NOTE_CHARS} characters at most.`);
  return updateStore((store) => {
    const list = (store.homeNotes ??= []);
    if (list.length >= MAX_HOME_NOTES) throw new Error(`There are already ${MAX_HOME_NOTES} notes; remove some first.`);
    const note: HomeNote = { id: newId('n', list), text, createdAt: now.toISOString(), by: input.by };
    list.push(note);
    return note;
  });
}

export function removeHomeNote(id: string): HomeNote | undefined {
  const key = id.trim().toLowerCase();
  return updateStore((store) => {
    const list = store.homeNotes ?? [];
    const gone = list.find((n) => n.id.toLowerCase() === key);
    store.homeNotes = list.filter((n) => n !== gone);
    return gone;
  });
}

/** Lines for a brain prompt, or [] when there are no notes. */
export function homeNoteLines(store: AgentStore = readStore()): string[] {
  const notes = store.homeNotes ?? [];
  return notes.length ? ['', "The owner's notes about the home (keep them in mind):", ...notes.map((n) => `- ${n.text}`)] : [];
}

export function describeIgnore(i: Ignore): string {
  const who = i.agent === 'all' ? 'all agents' : AGENTS[i.agent].label;
  return `${i.id}: \`${i.pattern}\` (${who})${i.until ? ` until ${i.until.slice(0, 16).replace('T', ' ')} UTC` : ''}: ${i.reason}`;
}
