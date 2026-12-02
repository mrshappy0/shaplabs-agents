/**
 * The "presence" message: one Discord message, edited in place by plain code
 * (no LLM), that shows what the agents are watching, when they'll look next,
 * and today's spend. The same text answers `/agents status`.
 *
 * Edits are throttled (at most one per PRESENCE_TIMING.minIntervalMs); the
 * latest state is always flushed by a trailing timer. AGENT_PRESENCE=off
 * disables posting (the test suite sets it).
 */
import { editMessage, postMessage } from '../utils/discord-bot';
import { AGENT_IDS, AGENTS, dailyBudgetUsd } from './config';
import { agentLog } from './budget';
import { agentState, globalToday, readStore, updateStore, type AgentStore } from './state';

export const PRESENCE_TIMING = { minIntervalMs: 60_000 };

function ago(iso: string, now: Date): string {
  const mins = Math.round((now.getTime() - new Date(iso).getTime()) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  return `${Math.round(mins / 60)}h ago`;
}

function inTime(iso: string, now: Date): string {
  const mins = Math.round((new Date(iso).getTime() - now.getTime()) / 60_000);
  if (mins < 1) return 'now';
  if (mins < 60) return `in ${mins}m`;
  return `in ~${Math.round(mins / 60)}h`;
}

/** Plain-text status of all agents. Pure: reads the store it's given. */
export function renderStatus(store: AgentStore, now = new Date()): string {
  const lines: string[] = [];
  const watches = Object.values(store.watches);
  lines.push(
    watches.length > 0
      ? `👁 Watching ${watches.length} updated container${watches.length === 1 ? '' : 's'}: ` +
          watches.map((w) => `\`${w.container}\` (since ${ago(w.startedAt, now)})`).join(', ')
      : '👁 Watching: nothing right now. The watchdog starts after an update is applied.',
  );

  for (const id of AGENT_IDS) {
    const state = agentState(store, id, now);
    const next = Object.entries(store.wakes)
      .filter(([, w]) => w.agent === id)
      .sort(([, a], [, b]) => a.at.localeCompare(b.at))[0];
    const parts = [
      `**${AGENTS[id].label}**${state.paused ? ' ⏸ paused' : ''}`,
      `${state.today.llmWakes}/${AGENTS[id].llmWakesPerDay} LLM wakes today`,
      next ? `next look ${inTime(next[1].at, now)}: ${next[1].reason}` : 'no look scheduled',
    ];
    lines.push(parts.join(' · '));
  }

  const spent = globalToday(store, now).spendUsd;
  lines.push(`💸 Today: ~$${spent.toFixed(3)} of $${dailyBudgetUsd().toFixed(2)}${spent >= dailyBudgetUsd() ? ' (cap reached: rules only)' : ''}`);
  return lines.join('\n');
}

let lastEditAt = 0;
let trailing: ReturnType<typeof setTimeout> | null = null;

async function pushPresence(): Promise<void> {
  const channelId = process.env.DISCORD_CHANNEL_ID;
  if (!channelId) return;
  const store = readStore();
  const content = renderStatus(store);
  const existing = store.presence?.channelId === channelId ? store.presence.messageId : undefined;
  if (existing) {
    try {
      await editMessage(channelId, existing, { content });
      return;
    } catch {
      // Deleted (e.g. by /clear) or not editable: post a new one below.
    }
  }
  const msg = await postMessage(channelId, { content });
  updateStore((s) => {
    s.presence = { channelId, messageId: msg.id };
  });
}

/** Ask for the presence message to show the current state. Never throws. */
export function refreshPresence(): void {
  if (process.env.AGENT_PRESENCE === 'off') return;
  const run = () => {
    lastEditAt = Date.now();
    trailing = null;
    pushPresence().catch((err) =>
      agentLog('presence.failed', { error: err instanceof Error ? err.message : String(err) }),
    );
  };
  const wait = lastEditAt + PRESENCE_TIMING.minIntervalMs - Date.now();
  if (wait <= 0 && !trailing) {
    run();
  } else if (!trailing) {
    trailing = setTimeout(run, Math.max(0, wait));
    trailing.unref?.();
  }
}
