# Design: event-driven agents ("cheap senses, expensive brain")

Status: **all six agents built** (step 1: watchdog, 2026-12-02; steps 2–4: the five
monitors, 2026-12-02). See [architecture](architecture.md#flow-6-monitor-agents-event-driven).
Written 2026-12-02.

Decisions taken (2026-12-02): $1/day global budget; agents post in the existing
channel; senses run inside the Mastra container; the watchdog polls the Unraid
API (no Docker socket).

How step 1 differs from the sketch below:
- State (budgets, pending wakes, watches) is a JSON file next to
  `discord-pending.json`, not LibSQL tables: one small file, one process, same
  pattern as the approval store. Run costs go to `logs/agent-runs.log`.
- The brain doesn't call a `scheduleNextCheck` *tool*: it returns
  `nextCheckMinutes` in its structured output and code passes that to
  `scheduleNextCheck()`. Same contract (clamped, one pending wake per key), one
  LLM step per wake.
- Not built yet: the hourly spend-rate alarm (the daily cap and the per-agent
  and per-watch caps are), and rollback buttons (the watchdog only reports).

How steps 2–4 differ from the sketch below:
- The five monitors share one generic runner and one Inngest workflow; each
  agent is just its senses and rules (`src/autonomy/monitors/*.ts`).
- Tower sentinel: the Unraid API has no SMART attributes, only pass/fail, so
  disk health comes from Unraid's disk status, I/O error counts, temperatures,
  parity history and Unraid's own notifications (which include SMART warnings).
- Media doctor polls Radarr / Sonarr / Jellyfin instead of taking webhooks:
  nothing new to expose.
- Network watcher covers UniFi devices and new clients. Protect events and
  IPS alerts aren't in the integration API; not built.
- Backup verifier reads the dated `ab_*` folders through the Unraid API (they
  sit at the top of the pool on Tower); it can see dates, not sizes.
- HA experiment learns what's already broken on its first run and only reports
  what breaks afterwards.

## Problem

Today an LLM only acts when a clock or a person tells it to: the daily Inngest cron
(`0 18 * * *`), `/docker-check`, or a chat message. That's predictable and cheap, but:

- It reacts slowly. A container that starts crash-looping at 19:00 goes unnoticed until
  someone looks.
- It feels mechanical. "Daily" means one look at 18:00 UTC, not someone keeping watch.
- Every new agent we add would be one more cron line.

We want agents that seem to be watching all the time and to choose when to look, **with a
hard cost ceiling that code enforces, not the model**. An agent must never be able to
decide to run every minute.

## Core pattern

```
          always on, no LLM ($0)                         only when it's worth it ($)
┌──────────────────────────────────────┐        ┌──────────────────────────────────────┐
│ SENSES                               │        │ BRAIN                                │
│  collectors: poll / webhook / stream │ event  │  tier 0: rules (code)                │
│  → normalise → dedupe → debounce     │ ─────▶ │  tier 1: gpt-5-mini triage           │
│  → "is this interesting?" (rules)    │        │  tier 2: gpt-5.2 agent with tools    │
│  → keep state & baselines (LibSQL)   │        │  → report / propose action / sleep   │
└──────────────────────────────────────┘        └──────────────────────────────────────┘
                 ▲                                              │
                 └──── scheduleNextCheck(delay, reason) ────────┘
                        (clamped + budgeted in code)
```

1. **Senses** are plain TypeScript. They poll APIs or take webhooks, turn what they see into
   events, drop duplicates, and decide with deterministic rules whether something is worth
   waking the brain for. They keep baselines in LibSQL ("disk 3 had 0 reallocated sectors
   last week"). They cost nothing.
2. **The brain** is tiered. Most events stop at rules. The rest go to a cheap triage model
   that answers "does this matter, and how much?". Only real findings reach the full agent.
3. **Self-scheduling:** the brain can ask to look again later. The request goes through
   code that clamps the delay and charges it against a budget.

This is the pattern we already reached in the update workflow (rules classify, the LLM only
summarises) — extended to *when* agents run, not just *what* they decide.

## What the stack already gives us (verified against installed packages)

> **Update 2026-12:** Inngest has been removed. Wakes are now one-off Mastra
> schedules (`runAt`) and the heartbeats are declared `schedule` crons on the
> workflows; flow control is an in-process gate (`src/autonomy/flow-gate.ts`).
> See [architecture: how the schedules work](architecture.md#how-the-schedules-work).
> The Inngest notes below are kept as the original design record.

Checked in `@mastra/inngest@1.8.3` and `inngest@4.x`:

| Need | Available | Where |
|---|---|---|
| Event-triggered workflows | Every Mastra Inngest workflow is an Inngest function triggered by the event `workflow.<id>`. A sense can start one with `inngest.send({ name: 'workflow.<id>', data: { inputData } })`. | `chunk-*.js` `getFunction()` |
| Flow control on workflows | `concurrency`, `rateLimit`, `throttle`, `debounce`, `priority` are accepted in `createWorkflow({...})` and passed to Inngest. Enforced by the scheduler, not the model. | `dist/types.d.ts` `InngestFlowControlConfig` |
| Durable sleep | Workflow `.sleep()` / `.sleepUntil()` map to Inngest `step.sleep` / `step.sleepUntil` (survives restarts). | `executeSleepDuration` |
| Delayed wake-up | Inngest events accept a future `ts`, so "wake me in 2h" is a single `inngest.send` with `ts`. | Inngest event API |
| Raw Inngest functions (custom triggers, `batchEvents`) | `serve({ mastra, inngest, functions: [...] })` registers extra functions next to the workflows. | `dist/serve.d.ts` |
| Cancel a pending run | `cancel.workflow.<id>` event. | `cancelOn` in `getFunction()` |

Gaps:
- The Mastra wrapper doesn't expose `batchEvents` or custom trigger names. If we need them,
  we write a raw Inngest function and pass it through `functions`.
- Flow control applies to the event-triggered function, **not** the cron function
  (`workflow.<id>.cron`). Keep crons as heartbeats that call into budgeted code.
- `isDev: true` is hard-coded in `src/mastra/inngest/index.ts`. That's fine for the
  self-hosted dev server in docker-compose, but check the delayed `ts` events and flow
  control behave the same there before relying on them.

## Cost controls (layered; each one works if the one before fails)

| Layer | Mechanism | Default |
|---|---|---|
| 1. Senses filter | Rules + dedupe + debounce. Most events never reach a model. | Per collector |
| 2. Scheduler flow control | `throttle` / `rateLimit` / `concurrency: 1` on every brain workflow. | e.g. `rateLimit: { limit: 6, period: '1h' }` |
| 3. Clamped self-scheduling | `scheduleNextCheck` clamps delay to `[minDelay, maxDelay]` in code. | 15 min … 24 h |
| 4. Daily wake budget | Counter per agent per day in LibSQL. Once spent, scheduled wakes are dropped; only events rated `urgent` by rules still get through, up to a separate hard cap. | 20 wakes, +5 urgent |
| 5. Per-run ceiling | `maxSteps` and a token limit on each `generate()`. | 8 steps |
| 6. Model tiering | Triage on `gpt-5-mini`; `gpt-5.2` only for real findings. | — |
| 7. Spend ledger + kill switch | Record token usage from each run's result; convert to $ with a price table in config. If the last hour is over N× the 7-day hourly average, or the day is over budget: pause the agent (flag in LibSQL) and post to Discord. | $1/day global |
| 8. OpenAI project budget | Last resort. **Check** whether it's a hard cap or only an alert on this account; don't count on it. | Set to ~2× the global budget |

The brain sees its own budget in its prompt ("wakes used today: 6/20, spend: $0.04/$1.00").
Agents plan better when they know their limits, and it shows up in their reasoning.

### `scheduleNextCheck` contract

```ts
// The tool the brain calls. The model proposes; the code decides.
scheduleNextCheck({
  delayMinutes: number,     // requested
  reason: string,           // shown in Discord status + logs
  focus?: string,           // what to look at next time (e.g. "disk3 SMART")
}) → {
  scheduledFor: string,     // ISO time actually used
  clampedFrom?: number,     // set if the request was out of bounds
  budgetLeft: number,       // wakes left today
  accepted: boolean,        // false if budget is spent → next wake is tomorrow's heartbeat
}
```

Rules in code:
- Delay clamped to `[minDelay, maxDelay]` per agent.
- **At most one pending self-wake per agent.** A new call replaces the old one (cancel then
  send), so an agent can't stack wakes.
- If no wake is scheduled, a low-frequency heartbeat cron (e.g. every 6 h) still runs the
  senses, and the brain once a day at most. Nothing goes silent forever.

### Cost visibility ("would I even know?")

- Every brain run writes `{ agent, trigger, model, inputTokens, outputTokens, $est, outcome }`
  to a `agent_runs` table.
- The daily digest gets one line per agent: `tower-sentinel · 7 wakes · ~$0.03 · 1 finding`.
- A `/agents` slash command shows budget, spend, next scheduled wake and the reason, plus
  `pause` / `resume`.
- Kill switch alerts go to Discord immediately.

## Presence for free

Plain code (no LLM) keeps one pinned Discord message (or the channel topic) up to date:

```
👁 Watching · 37 containers · 6 disks · 2 APs
Last event 4m ago (radarr: import ok) · Next look ~2h — tower-sentinel: "parity check running, recheck after"
Today: 9 wakes · ~$0.05
```

This is what makes the agents *feel* always on. Edits are rate-limited (e.g. once every
5 minutes) to stay within Discord's limits.

## Agents

All of them use the same plumbing (senses → triage → brain → `scheduleNextCheck`). Ordered
by suggested build order. **Every agent starts report-only**; any action needs a Discord
approval button, same as the updater.

### 1. Post-update watchdog

Extends the Docker updater; the cheapest one to build and the clearest test of self-scheduling.

- **Trigger:** `dockerApplyUpdatesWorkflow` finishes → emits `watchdog.watch` per container.
- **Senses:** container state, restart count, healthcheck, error-ish log lines
  (`error|fatal|panic|exception`) compared to the same window before the update.
- **Brain:** "healthy, stop watching" / "check again in N min" / "regression → propose
  rollback". Watching ends after 24 h whatever happens.
- **Budget:** 4 wakes per update.
- **Open question:** rollback needs the previous image digest; record it in the apply
  workflow's preflight step.

### 2. Tower sentinel

Health of the server itself. **Read-only, permanently.** It must never call array, parity,
disk, reboot or shutdown mutations; only use read queries from the Unraid API's allowlist.

- **Senses:** Unraid notifications, array/parity status and history, SMART attributes per
  disk, temperatures, cache and share fill, mover state, UPS status. Polled every 5–15 min
  by code.
- **Interesting:** changes in SMART attributes (reallocated, pending, CRC), parity errors > 0
  or a check slower than usual, cache fill trend that will hit 90 % within 48 h, new
  `warning`/`alert` notifications, UPS on battery.
- **Brain:** reasons about trends instead of thresholds ("disk 3 reallocated 0 → 8 this week,
  same disk as last month's CRC errors").
- **Budget:** 10 wakes/day.

### 3. Media pipeline doctor

- **Senses:** Radarr/Sonarr webhooks (`Grab`, `Download`, `ImportFailed`, `Health`) to a new
  signed route next to `/discord`, plus a queue poll for stuck items; Jellyfin
  playback/transcode errors.
- **Interesting:** item stuck > 6 h, repeated import failures, health warnings, transcode
  failures for one file.
- **Brain:** groups failures and suggests the likely cause (permissions, path mapping, a
  failing indexer).
- **Budget:** 6 wakes/day.

### 4. Network watcher

- **Senses:** UniFi alarms and events, client list diff, device up/down, Protect events.
- **Interesting:** an unknown client joins, an AP or switch goes offline, a sudden jump in
  IPS events. Protect motion events are **batched** (one summary per window, never per
  event; this is where a raw Inngest function with `batchEvents` makes sense).
- **Budget:** 6 wakes/day.

### 5. Home Assistant anomaly agent (experiment)

HA's own automations already cover the essentials. This one is an **experiment** to find out
whether a model notices things the rules don't.

- **Senses:** automation traces that error, entities `unavailable` for > 1 h, daily energy
  use against a 14-day baseline, doors/locks in an unusual state for the time of day.
- **Brain:** one daily review plus urgent wakes only. Strictly read-only.
- **Budget:** 3 wakes/day, $0.10/day cap. After 30 days, review: did it find anything HA
  didn't? If not, turn it off.

### 6. Backup verifier

- **Senses:** appdata backup and flash backup folders: newest file age and size compared to
  the previous one.
- **Interesting:** missing, older than expected, or size dropped > 30 %.
- **Brain:** rarely needed; rules catch most of it. The LLM only writes the alert text.
- **Budget:** 1 wake/day.

## Shared building blocks (build once)

| Block | What it is |
|---|---|
| `src/senses/` | One collector per source: `poll()` or a webhook handler → `SenseEvent { agent, kind, key, severity, data }`. |
| `sense_state` table | Last values and baselines per key, used for diffs and trends. |
| `dispatchEvent()` | Dedupe on `key` within a window, apply the rules, then `inngest.send('workflow.<agent>')` or drop. |
| `agent_budget` / `agent_runs` tables | Daily wake counts, spend ledger, pause flag. |
| `scheduleNextCheck` tool | Shared Mastra tool with per-agent limits from config. |
| `brain` workflow factory | `createBrainWorkflow({ id, agent, limits })` that adds flow control, the budget check before the LLM step, cost logging after it, and the Discord report. |
| Presence updater | Edits the pinned status message. |
| `/agents` slash command | Status, pause, resume. |

## Rollout

1. **Plumbing + watchdog.** Shared blocks, budgets, ledger, presence message, post-update
   watchdog. Tests: budget clamp, one pending wake per agent, kill switch, dedupe — all
   with mocked HTTP, as usual.
2. **Tower sentinel**, read-only, 2 weeks of observing before tuning thresholds.
3. **Media doctor and network watcher.**
4. **HA experiment and backup verifier.** Review the HA agent after 30 days.

Each step is its own PR. After step 1, look at a week of `agent_runs` to check the real
costs against the estimates before adding more agents.

## Decisions to make

- Global daily budget (proposed $1/day) and the OpenAI project budget behind it.
- Does everything post to the current channel, or does each agent get its own (or a thread)?
- Sense polling runs inside the Mastra container (simple) or as a separate small service
  (isolated from Mastra restarts)? Proposal: same container to begin with.
- Docker events: the app reads Unraid's GraphQL API today, not the Docker socket.
  Polling GraphQL every minute is enough for the watchdog; mounting the socket
  read-only would give real-time events but widens access. Proposal: poll.
