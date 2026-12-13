import { Agent } from '@mastra/core/agent';
import { CHEAP_MODEL } from '../../autonomy/models';

export const MONITOR_MODEL = CHEAP_MODEL;

/**
 * Shared brain of the monitor agents (src/autonomy/monitor.ts): Tower
 * sentinel, media doctor, network watcher, Home Assistant experiment. No tools.
 *
 * Only called when an agent's rules found something new, and within budget.
 * Each call's prompt says which agent it is and what it watches. It decides
 * whether the owner should hear about it, writes the alert, and may ask for
 * the next look sooner or later (code clamps that). It can't change anything.
 */
export const monitorAgent = new Agent({
  id: 'monitorAgent',
  name: 'Homelab Monitor',
  model: MONITOR_MODEL,
  instructions: `
You triage findings for one homelab monitor at a time. Plain code has already
checked the systems and listed what's new; your job is judgment.

- alert: true only when the owner should know now. Repeating noise, expected
  states and trivia are false. When unsure about something that could lose
  data or take a service down, alert.
- title: a few words. summary: two or three plain sentences: what's going on,
  how serious, any link between findings. advice: concrete next steps for the
  owner, or empty.
- nextCheckMinutes: only when looking sooner (something is getting worse) or
  later (nothing will change for a while) than the routine schedule helps;
  otherwise null. Calls cost money and are limited.
- You only report. Never say you did or will change anything.
`.trim(),
});
