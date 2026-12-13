# Design: event-driven agents ("cheap senses, expensive brain")

Status: **all six agents built** (step 1: watchdog, 2026-12-02; steps 2–4: the five
monitors, 2026-12-02). See [architecture](architecture.md#flow-6-monitor-agents-event-driven).
Written 2026-12-02. Chat cost control (Mastra `TokenCostControl` and `ModelSelectionProcessor` on the
chat agent) added 2026-12-10: see [Chat cost control](#chat-cost-control).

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
│  → normalise → dedupe → debounce     │ ─────▶ │  tier 1: gpt-6.1-terra triage           │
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
| 6. Model tiering | Triage on `gpt-6.1-terra`; `gpt-5.2` only for real findings. | — |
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

## Chat cost control

Added 2026-12-10 with Mastra core 1.89. Verified against `@mastra/core` 1.89.0, `@mastra/duckdb`
1.19.4 and `@ai-sdk/openai` 4.0.133. Code: `src/mastra/agents/chat-cost-control.ts`.

The budgets above covered the event-driven agents, but not the chat agent (`dockerManagerAgent`),
the most expensive LLM path: gpt-5.2, up to 12 steps per message, each step resending up to 32k
tokens of history. Nothing capped it. Two Mastra processors now do, as input processors on that
agent.

### TokenCostControl: two ceilings on chat

| Limit | Scope | Default | What the owner sees |
|---|---|---|---|
| Per message | `run` (this trace) | `CHAT_TURN_BUDGET_USD` = $0.50 | The reply says the request was stopped, what it cost, and to ask for one thing at a time |
| All chat | `resource` `discord`, rolling `24h` | `CHAT_DAILY_BUDGET_USD` = $2 | One heads-up in the channel at 80% (once per UTC day); at the limit every chat message gets a short "budget used" reply saying slash commands, buttons, the daily check and the monitors still work |

`TokenCostControl` reads spend from observability metrics (`getMetricAggregate`), which LibSQL
doesn't implement: with LibSQL alone it fails open on every step and never trips. So the
observability domain moved to DuckDB (composite storage in `src/mastra/storage.ts`; LibSQL keeps
memory, workflows and everything else). An integration test runs an agent with a stub model through
the real exporter into DuckDB and checks that the second message is blocked
(`test/integration/chat-cost-limits.test.ts`).

Limits are approximate: metrics are written in batches, so a fast run can go a little past a limit
before it shows. Cost comes from Mastra's own price table, not ours.

### Why `src/autonomy/budget.ts` stays

`TokenCostControl` doesn't cover what the monitor agents and the watchdog need, so their budget code
is kept as it is:

- It aborts a run that has already started. Our agents decide *before* calling the model, and when
  the budget is spent the rules post the alert instead (an alert is never lost to a budget).
- It has no LLM-wake counts per agent, per-watch caps, UTC-day reset or pause flag, and nothing for
  `/agents`, the presence message or the self-scheduling budget (`budgetLeft`).
- Those agents run one step per wake (`maxSteps: 1`), so a per-run ceiling would add nothing.

The two don't overlap: the autonomy budget counts only the monitor/watchdog brains; chat is limited
only by `TokenCostControl`. (The daily changelog summary, one gpt-6.1-terra call per check, is under
neither; it costs well under a cent.)

### ModelSelectionProcessor: gpt-6.1-terra for plain questions

Most chat is "what's pending?", "what are you ignoring?". Those now run on gpt-6.1-terra;
everything else stays on gpt-5.2. A classifier (OpenAI decision model `gpt-6-luna`, ~$0.0001 per
message) picks the route. Rule we followed: **a turn that can apply updates or change anything must
not run on the weaker model.** How that's ensured, in layers:

1. **Rules first** (`keepStrongModel()`, plain code). A message that asks for an action (update,
   apply, ignore, mute, note, restart…), confirms something ("yes", "do it", "go ahead"), uses polite
   request phrasing ("can you…"), asks for a diagnosis (why, error, logs, failed, safe…), isn't
   clearly a question, or is long never reaches the classifier. This matters because the classifier
   only sees the latest message: on its own, "yes" or "sonarr" can't be judged.
2. **Confident or nothing.** The classifier must put at least 65% on "read-only"; below that, with no
   probabilities, on refusal, on any error or if it takes over 10 s, the agent keeps gpt-5.2 (Mastra's
   processor abstains; the 10 s cap is ours, because the routing call runs outside the chat's
   `modelSettings.timeout`). The chat timeouts in `timeouts.ts` apply whichever model runs.
   Its instructions say "when in doubt, choose act-or-diagnose". (The bar started at 85%, but those
   instructions keep plain lookups at 72–84%, so nothing was routed; 65% still needs a clear lean, and
   step 3 makes a wrong route harmless.)
3. **No write tools on the cheap route.** A message routed to gpt-6.1-terra gets only
   `check-docker-updates` (report-only) and `list-agent-alerts` for every step. Even a wrong route
   can't apply updates, ignore alerts or edit notes; at worst gpt-6.1-terra answers a question less
   well, or says it can't do something the owner then asks for directly.
4. The decision applies to the whole run (`scope: 'run'`): Mastra measured that routing only the
   first step saves almost nothing, because later steps carry the context.

`CHAT_MODEL_ROUTING=off` turns routing off. Mastra warns that routing can cost more than it saves
because provider prompt caches aren't shared between models; here the cheap route is ~7× cheaper
per token, so that doesn't flip the result.

### Where spend shows up

- Studio → **Metrics**: cost and tokens per model and per agent (needs the DuckDB metrics; it was
  empty with LibSQL). Traces show each step's model, the classifier call as its own span, and a
  tripwire span when a limit stops a run.
- `logs/agent-runs.log`: `chat.route` (model, by rules or classifier, choice, probability or why it
  abstained) and `chat.budget` (threshold, scope, spent, limit).

### Expected cost, before and after

Assumptions: ~10 chat messages a day, ~60% plain questions; a typical turn is 2 steps with ~23k input
and ~600 output tokens in total.

| | Before | After |
|---|---|---|
| Plain question | ~$0.048 (gpt-5.2) | ~$0.007 (measured on gpt-5-mini; gpt-6.1-terra costs 2.5–4x per token) + ~$0.0001 routing |
| Action or diagnosis | ~$0.05–0.30 | same |
| Typical day | ~$0.50 | ~$0.24 |
| Worst case | unbounded (12 steps × 32k tokens ≈ $0.70 per message, any number of messages) | $0.50 per message, $2 per 24 h |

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
