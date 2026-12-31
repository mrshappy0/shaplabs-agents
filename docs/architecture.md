# Architecture

How the pieces fit together.

## Overview

```
Discord Channel
    │
    ├─ User types a message ──▶ Discord Gateway (WebSocket, ──▶ dockerManagerAgent
    │                           Mastra Channels)                  (gpt-5.2, with Memory)
    │                           src/server/discord-channel.ts
    │                                                            Shared thread: discord-{channelId}-chat
    │                                                            input processors: cost limits (TokenCostControl ×2),
    │                                                            model router (plain read-only questions → gpt-6.1-terra)
    │                                                                 │ can run
    │                                                        ┌────────┴────────┐
    │                                                        ▼                 ▼
    │                                          dockerUpdateCycleWorkflow  dockerApplyUpdatesWorkflow
    │
    ├─ User clicks /docker-check ──┐   Over the same Gateway connection
    │                              │     → discord-channel.ts (onSlashCommand / onAction)
    ├─ User clicks approval button─┤   (the Discord app has no Interactions Endpoint URL)
    │                              │
    │                              ▼
    │                         discord-commands.ts
    │                              │
    │             /docker-check    │    approval button
    │                    ▼         │         ▼
    │        dockerUpdateCycleWorkflow   dockerApplyUpdatesWorkflow
    │        (directly — no agent)       (directly — no agent)
    │
    └────────────── all workflows post their result embeds to the channel

dockerUpdateCycleWorkflow internals:
    list (Unraid GraphQL) → registry digest check → GitHub releases
      → fixed rules (src/utils/update-rules.ts): safe / reviewFirst / skip
      → dockerClassifierAgent (gpt-6.1-terra, no tools): changelog summaries; concerns can only escalate safe → reviewFirst
      → auto-apply safe updates → Discord embed (+ buttons for reviewFirst)

Mastra schedule (daily 18:00 UTC)
    └─▶ dockerCronWorkflow ──▶ dockerUpdateCycleWorkflow (directly — no agent)

dockerApplyUpdatesWorkflow ──(each container on a new image)──▶ post-update watchdog
    one-off Mastra schedule per container (runAt) ──▶ postUpdateWatchdogWorkflow
      senses: Unraid container state at +5/+15/+30/+60 min → rules (no LLM)
      problem + budget left → watchdogAgent (gpt-6.1-terra, no tools): recovered / keep-watching / regression
      keep-watching → scheduleNextCheck (clamped, one pending wake per container) → next one-off schedule
    Mastra schedule (every 30 min) ──▶ same workflow, heartbeat: re-arm lost wakes, close watches > 24 h

Monitor agents (Tower sentinel, media doctor, network watcher, backup verifier, HA experiment)
    one-off Mastra schedule per monitor (key "<agent>:main", runAt) ──▶ monitorAgentsWorkflow
      senses: each agent's APIs → findings with stable ids (no LLM)
      nothing new → next routine check (15 min – 6 h, per agent)
      new findings + budget → monitorAgent (gpt-6.1-terra, no tools): alert or let go, optional next-check
      otherwise → rules post the alert
    Mastra schedule (every 30 min) ──▶ same workflow, heartbeat: arm any monitor without a pending wake
```

## Request flows

### Flow 1: User types a message in Discord

1. Mastra Channels holds the Discord Gateway connection (`@chat-adapter/discord`, discord.js) for `dockerManagerAgent` and calls our `onMessage` handler in `discord-channel.ts`
2. Filters: must be top level in `DISCORD_CHANNEL_ID`, not a bot, not a DM, must have content. DMs and other channels are never answered. Messages sent while the agent is still answering are queued and handed over with the next turn (Chat SDK would drop them by default). An `@mention` of the bot in the channel makes the adapter open a Discord thread; the answer goes there, on the same shared memory thread.
3. Calls `dockerManagerAgent.generate(message, { memory: { resource, thread }, maxSteps: 12 })` with the author's Discord id in the request context (chat tools that change things check it against `DISCORD_APPROVER_IDS`). We don't use Mastra's default channel handler: it would give the channel a new random memory thread and stays silent when the agent runs out of steps.
   Before the model runs, the agent's input processors (`src/mastra/agents/chat-cost-control.ts`) apply:
   - **Cost limits** (Mastra `TokenCostControl`, checked before every step): at most
     `CHAT_TURN_BUDGET_USD` (default $0.50) per message and `CHAT_DAILY_BUDGET_USD` (default $2) for
     all chat in any rolling 24 hours, read from the cost Mastra records for each model call. At 80%
     of the daily limit one heads-up is posted; at a limit the agent stops and replies with what
     happened and what still works.
   - **Model routing** (Mastra `ModelSelectionProcessor`): plain read-only questions ("what's
     pending?") run on gpt-6.1-terra with only the read-only tools; everything else stays on gpt-5.2.
     See [Chat cost control](design-event-driven-agents.md#chat-cost-control) for the safety rules.
4. Memory loads the last 20 messages from the shared thread (the conversation, not cron or slash-command results)
5. The agent has two tools (`src/mastra/tools/docker-chat-tools.ts`):
   - `check-docker-updates`: runs the check workflow **report-only** (`autoApply: false`, `notify: 'never'`). Nothing is applied or posted; the agent summarises.
   - `apply-docker-updates`: applies only the containers the user explicitly named (or a dry run).
6. Agent replies; reply is posted back to the channel via the bot token

### Flow 2: `/docker-check` slash command

1. The command arrives over the Gateway (the Discord app has no Interactions Endpoint URL): the adapter acknowledges it privately and Mastra calls `onSlashCommand` in `discord-channel.ts`. Unknown commands are refused, never sent to the LLM.
2. It runs `runDockerCheck` in `discord-commands.ts`
5. Runs `dockerUpdateCycleWorkflow` **directly** (no LLM manager in the path — "run a check now" is deterministic), which:
   - **Step 1**: Lists all containers from Unraid GraphQL API
   - **Step 2**: Leaves out compose stacks and containers without an Unraid template (Unraid can't update them; the owner does, by hand): they are never sent to a registry, and the report's footer names them. Checks each of the rest against its Docker registry for a digest change. Lookups that can't change (manifest → config digest, config → version label) are kept in `registry-cache.json`, so after a restart an unchanged image costs a token and a free `HEAD`. ghcr.io checks run three at a time, and a ghcr burst limit (HTTP 429) is retried after 30, 60 and 90 s
   - **Step 3**: Merges results — splits into: needs update, digest-pinned, up-to-date, errors
   - **Step 4**: Fetches GitHub release notes for containers that have updates
     - The target version is the new image's own `org.opencontainers.image.version` label (read from its config blob, which isn't a counted Docker Hub pull), falling back to GitHub's latest stable release. Only stable release notes between the running and target versions reach the rules and the LLM. A same-version image is reported as a rebuild.
   - **Step 5**: fixed rules classify each update (pre-release → skip; major or 0.x minor bump, database image, explicit breaking-change notes or `DOCKER_UPDATE_REVIEW_ALWAYS` → reviewFirst; rebuild-only updates → skip except on `DOCKER_REBUILD_DAYS`; otherwise safe). App checks use the app's own API where that answers the question better than release notes (Jackett: only removals of indexers you have configured need approval). `dockerClassifierAgent` only writes changelog summaries: its *concerns* (things you must do) escalate safe → reviewFirst, its *notes* are shown as info. Counts and headline are computed in code.
6. Posts one Discord message: the report, with approval buttons for new `reviewFirst` updates (state saved to `discord-pending.json`). A container still waiting for approval that this check found up to date was updated outside the bot (Unraid's Docker tab, a manual pull): its approval is dropped and the report says so
7. Auto-applies `safeToUpdate` containers via `dockerApplyUpdatesWorkflow`, which adds its results to that same message. Jellyfin isn't restarted while someone is watching (`JELLYFIN_URL`/`JELLYFIN_API_KEY`); it's retried at the next check.
8. Every step is written to the update run log (`/data/logs/docker-updates.log`)

### Flow 3: User clicks an approval button

1. The click arrives over the Gateway (`onAction` in `discord-channel.ts`, acknowledged as a deferred update, answers are private follow-ups). Other button ids go to Mastra's default action handler.
2. `discord-commands.ts` checks `DISCORD_APPROVER_IDS` and decodes the `custom_id`: `apply_one:{runId}:{containerName}` or `apply_all:{runId}`
3. Looks up the pending state from `discord-pending.json` using `runId`
4. Fires `dockerApplyUpdatesWorkflow` for the selected container(s)
5. Apply workflow: preflight re-check → Unraid mutation → verification
6. Posts apply result embed to channel

### Flow 4: Scheduled daily check

1. Mastra's built-in scheduler fires `dockerCronWorkflow` at `0 18 * * *` (`timezone: 'UTC'`)
2. Its single step runs `dockerUpdateCycleWorkflow` **directly** — no LLM manager deciding whether to check, so the scheduled run is deterministic
3. Full check + auto-apply + Discord report — identical to Flow 2

#### How the schedules work

All scheduling runs inside the mastra container on Mastra's built-in scheduler
(no sidecar). It polls the `mastra_schedules` table in `mastra.db` (LibSQL)
every 10 seconds, or sooner when the next fire is due.

| Schedule | Row id | When |
|---|---|---|
| Daily update check | `wf_docker-cron-workflow` | `0 18 * * *` UTC |
| Watchdog heartbeat | `wf_post-update-watchdog-workflow` | every 30 min |
| Monitor heartbeat | `wf_monitor-agents-workflow` | every 30 min |
| Agent wakes | `schedule_wake-<key>` | one-off (`runAt`), one row per key |
| Learned schedules, nightly | `learned-nightly` | `0 10 * * *` UTC (03:00 MST / 04:00 MDT) |
| Learned schedules, weekly report | `learned-weekly` | `0 16 * * 0` UTC (Sunday 09:00 MST / 10:00 MDT) |

- **Declared in code.** The three recurring ones are the `schedule` field on
  their workflows. At boot Mastra creates or updates their rows; an unchanged
  config keeps the stored next fire time.
- **Missed ticks.** A fire that came due while the container was down (deploy,
  restart, Tower reboot) runs once on the first tick after boot. Several missed
  occurrences still run once; nothing is replayed in a burst.
- **No double runs.** Each occurrence is claimed with a compare-and-swap on the
  row's next fire time before the run starts, and the run id is derived from
  it (`sched_<rowId>_<fireAt>`). Delivery is best-effort: if the process dies
  between the claim and the start, that occurrence is skipped (the heartbeats
  re-arm lost agent wakes; the daily check runs again the next day).
- **Time zone.** Every schedule passes `timezone: 'UTC'`, so fire times don't
  depend on the container's TZ.
- **Engine.** Scheduled workflows run on the default in-process engine. Don't
  set `MASTRA_WORKERS`: when it is set, Mastra builds every workflow that
  declares `schedule` on the evented engine instead (a test checks this).
- **Flow control.** Mastra's scheduler has none, so the watchdog and monitor
  workflows run each wake through a flow gate (`src/autonomy/flow-gate.ts`):
  one at a time, at most 30 / 60 starts an hour, extra ones wait.
- **Seeing them.** Studio → Workflows → Schedules (`/studio/workflows/schedules`)
  lists every row with its next fire and trigger history, and can pause or
  resume one. The API is `GET /api/schedules` (JWT).

### Flow 5: Post-update watchdog (event-driven)

The first agent built on the "cheap senses, expensive brain" pattern
([design](design-event-driven-agents.md)). Code in `src/autonomy/`.

1. When an apply run puts a container on a new image, `startWatches()` records a
   watch and schedules the first look 5 minutes later: a one-off Mastra
   schedule (`runAt`) for `post-update-watchdog-workflow`.
2. Each wake first checks it is still the container's current wake (an older
   one is ignored), then reads the container from the Unraid API and applies
   rules: missing, not running, restart loop, failing healthcheck, or restarted
   since the update.
3. All clear at +60 min → the watch closes quietly. No LLM was used.
4. A problem → if the budget allows, `watchdogAgent` (gpt-6.1-terra, structured
   output, one step) says recovered, keep watching (and when, clamped to
   15 min – 6 h) or regression. A regression posts one alert. If there's no
   budget left (daily dollar cap, 12 LLM wakes a day, 3 per watch) the rules
   post the alert themselves.
5. Report only: the watchdog never changes a container.
6. Updates made outside the bot are watched too. The 30-min heartbeat lists the
   containers once (no LLM) and compares each image with the last one seen
   (`images` in `agent-state.json`; the first run only records). A changed
   image that the bot didn't put there (the apply run marks the containers it
   is updating) posts one "🔄 Updated outside the bot" message and starts a
   watch. Who did it comes from the Appdata Backup plugin's run log
   (`/tmp/appdata.backup/ab.log`, mounted read only), which updates containers
   after its backup on the 1st and 15th; anything else is "not the bot". The
   bot's own container is left out, since every deploy recreates it
   (`src/autonomy/outside-updates.ts`).
7. The same container list feeds a daily "⏹️ Not running" reminder. A container
   that has been off for 2 h is reported, then once a day until it runs again
   (rules only). Left out: `KEEP_STOPPED_CONTAINERS` (default `code,iperf3`),
   ones ignored with `container:<name>`, and the bot itself
   (`src/autonomy/stopped-containers.ts`).

Budgets, the pause flag and pending wakes live in `agent-state.json` next to
`discord-pending.json`. Every LLM call is logged with tokens and estimated cost
to `logs/agent-runs.log`. One Discord message, edited by code, shows what is
being watched, the next look and today's spend; `/agents` shows the same, and
approvers can `/agents pause` / `resume`.

### Flow 6: Monitor agents (event-driven)

Five agents share one runner (`src/autonomy/monitor.ts`) and one workflow
(`monitor-agents-workflow`). Each has its own senses in `src/autonomy/monitors/`:

| Agent | Reads | Every | LLM |
|---|---|---|---|
| Tower sentinel | Unraid API: array, disks, parity history, notifications, UPS; Fix Common Problems' last scan (`/tmp/fix.common.problems/errors.json`, mounted read only) | 15 min | 10/day |
| Media pipeline doctor | Radarr / Sonarr health + queue, Jellyfin activity log | 30 min | 6/day |
| Network watcher | UniFi integration API: devices, clients | 15 min | 6/day |
| Backup verifier | Unraid API: dated `ab_*` backup folders | 6 h | none |
| HA experiment | Home Assistant REST: states | 60 min | 3/day, $0.10/day |

A wake senses, then compares the findings with what was already reported (a
finding is reported once a day at most; one that clears and comes back is new).
Nothing new ends the wake. Something new goes to `monitorAgent` if the agent
has a brain and budget, otherwise the rules post it. Agents without their env
vars show as "not set up" in `/agents` and check again every few hours. All
of them only read. Unraid notifications and Fix Common Problems warnings are
reported once while they stay, not every day. An Appdata Backup error is held
until the plugin's "Backup done" notice (at most 3 h), because the plugin posts
the error mid-run; the report then says whether the run still finished.

**When the LLM is down** (`src/autonomy/llm-health.ts`, no LLM involved).
Failed LLM calls from the monitors, the watchdog and the changelog summaries,
and permanent errors in chat, post one "LLM not working" message: at once when
it can't fix itself (model retired, key refused, no credit), after two failures
in a row otherwise. It repeats daily until a call works, then says so. The
monitor heartbeat also asks OpenAI every 6 hours, and after each start, whether
each model in `src/autonomy/models.ts` still exists (a free call). All model
names live in that file.

**Ignores and home notes** (`src/autonomy/ignores.ts`). In the channel chat the
owner can say "ignore the thermostat battery", "what are you ignoring?" or
"remember: the garage remotes are only locked on vacation". The chat agent
turns that into an ignore (a `*` pattern over finding ids and titles, e.g.
`battery:sensor.t6_pro_*`, `container:code` for the watchdog; optional end
time) or a home note. Ignored findings are dropped before the rules or the
brain see them; notes go into every brain prompt. Only `DISCORD_APPROVER_IDS`
can change them (the gateway passes the author's id in the request context).
Stored in `agent-state.json`; the presence message shows how many are active.

### Flow 7: Learned schedules (Home Assistant from learned usage)

Home Assistant automations planned from patterns learned in the HomeData
archive (repo `shaplabs-homedata`: TimescaleDB with years of HA history, and a
Python learner). Code in `src/learned/`; the first use case is the Navien
recirculation preheat (`src/learned/use-cases/navien-recirc.ts`).

```
HA ──Scribe──▶ TimescaleDB ──▶ learner (Python, homedata network)
                                   │ windows for today          ▲ plan / score
                                   ▼                            │
learned-schedules-workflow (nightly) ─ window rules ─▶ HA calendar (one per use case)
                                                         │ live mode only
                                                         ▼
                                     HA automation on that calendar ──▶ e.g. button.navien_hot_button
```

Nightly, for each use case on its own:
1. Ask the learner to score yesterday's plan against what happened. It counts
   cold-start draws (20+ min after the previous one, so the pipes were cold):
   inside a window or up to 5 min after = hit, otherwise miss; a window with
   no draw at all = wasted; plus recirculation/burner minutes and gas, and
   what a "nobody home" rule would have changed (measured, never applied).
   The learner stores the scores. Contract: shaplabs-homedata `docs/learner-api.md`.
2. Ask the predictor for today's windows (the learner, by default; a use case
   can plug in another `Predictor`), and apply the use case's window rules:
   probability floor, lead time, min/max length, merge gap, max per day. The
   learner's windows already include its lead, so for recirculation the rules
   are only a safety net. A window means "keep the pipes hot from start to end".
3. Replace today's events on the use case's calendar. Only events with the
   `[learned:<id>]` marker are deleted; anything a person added stays.
4. Save the plan to the learner, so the next night scores exactly what was written.
5. Check the use case's live automation agrees with its mode (on in shadow
   mode, or off in live mode, is posted once).

It posts only on a failure or a mode mismatch. Sunday's weekly job posts the
scorecard (hit rate vs the week before, misses, wasted windows, minutes and
gas). `/agents` and the presence message show each use case's mode, today's
windows and yesterday's score.

**Modes** (env, per use case, e.g. `LEARNED_RECIRC_MODE`): `shadow` (default)
writes the calendar only; `live` means an HA automation triggered by that
calendar acts. That automation lives in HA and is turned on by the owner;
Mastra never presses anything. `off` skips the use case. Triggers come only
from learned usage: presence is at most a model input, never a trigger.

**Adding a use case:** a definition next to `navien-recirc.ts` (calendar,
event title, rules, mode env var, HA policy, live automation) listed in
`src/learned/use-cases/index.ts`, plus a learner use case of the same id.

**Home Assistant access** (`src/integrations/home-assistant/`): a dedicated
non-admin HA user (`HA_AUTOMATION_TOKEN`). HA has no per-entity permissions,
so each use case's `HaPolicy` is the boundary: it may write only its own
calendar(s) and call only the services it lists (recirculation lists none).
Reads (states, history, calendar events) are open.

**Chat** (`src/mastra/tools/home-data-tools.ts`): `query-home-data` runs one
read-only SELECT over the archive (see Security), `learned-schedule-status`
shows the schedules. Both are on the cheap model's read-only tool list.

## Memory and conversation continuity

The **gateway chat** path (Flow 1) is the only one that uses the LLM manager
agent, and it persists to one Mastra Memory thread:

```
resource: 'discord'
thread:   'discord-{DISCORD_CHANNEL_ID}-chat'
```

- The window is the last **20 messages** (configured in `docker-manager-agent.ts`).
- Memory holds the *conversation* — which containers you've discussed and prior
  decisions — not a cache of check results.
- The daily cron and `/docker-check` run the check workflow **directly** (no
  agent), so their results are **not** written to this thread. They post their
  report embeds to the channel instead. This is deliberate: it keeps the
  scheduled/slash checks deterministic and stops large check reports from
  crowding out real conversation in the agent's context window.
- Because of this, when you ask the chat agent about update status it runs a
  **fresh, report-only** check rather than answering from a stale/absent cached
  result. A chat question never applies updates; only the daily cron,
  `/docker-check`, Apply buttons and an explicit "update X" in chat do.

## Security

| Concern | How it's handled |
|---|---|
| Discord interaction authenticity | Interactions arrive over the bot's own authenticated Gateway connection; there is no inbound Discord endpoint to forge requests against |
| Public exposure | **Nothing is public.** The Discord Gateway is an outbound connection, so no Tailscale Funnel or open port is needed. `/api` and `/studio` are reachable on the LAN/tailnet only. Keep the Discord app's Interactions Endpoint URL empty. |
| Mastra REST API access | JWT auth (`MASTRA_JWT_SECRET`) — all `/api/*` routes require `Authorization: Bearer <jwt>`. Studio is served at `/studio` (the page is static; its API calls still need the token). |
| Unraid API | API key only sent server-side; never exposed to Discord or the browser |
| Sensitive data in traces | `SensitiveDataFilter` redacts keys/tokens from Mastra observability traces |
| Chat on the cheap model | A message routed to gpt-6.1-terra only gets the read-only tools (`check-docker-updates`, `list-agent-alerts`, `query-home-data`, `learned-schedule-status`); it can't apply updates or change alerts and notes, whatever the model decides |
| Mastra channel webhook | Mastra registers `POST /api/agents/dockerManagerAgent/channels/discord/webhook` without auth; it would accept forged "forwarded Gateway events" from anyone holding the bot token. We don't use it, so `hardenDiscordAdapter` makes it answer 404 (user middleware can't block it) |
| Gateway login loop | A bad or revoked bot token ends every Gateway session at once; `hardenDiscordAdapter` backs off 5 s → 15 min instead of Mastra's immediate retry |
| HomeData SQL from chat | The model writes the SQL, so it's untrusted. Layers: role `mastra_ro` (group `homedata_read`, SELECT only, `statement_timeout` and `default_transaction_read_only` on the role); every query in a `READ ONLY` transaction with its own 10 s timeout, always rolled back; a text check (one SELECT/WITH, no comments, no data-modifying CTEs, no `INTO`/`FOR UPDATE`, no file/sleep/settings functions); at most 200 rows and 20 000 characters back to the model |
| Home Assistant writes | Own non-admin HA user and token (`HA_AUTOMATION_TOKEN`), separate from the experiment's. Each use case may write only its own calendar and listed services; no "call any service". Nothing acts in HA unless the owner enables the use case's live automation |
| Discord pending state | `discord-pending.json` stored locally; entries expire after 24h; `runId` is a timestamp-based opaque ID |

## Key files

| File | Role |
|---|---|
| `src/mastra/index.ts` | Wires everything: Mastra instance, server config, routes |
| `src/server/discord-channel.ts` | Discord through Mastra Channels: chat, Gateway slash commands and buttons, adapter hardening |
| `src/server/discord-commands.ts` | What slash commands and approval buttons do |
| `src/mastra/agents/docker-manager-agent.ts` | Primary agent: orchestrates workflows, talks to user, holds memory |
| `src/mastra/agents/chat-cost-control.ts` | Chat agent's input processors: cost limits (TokenCostControl) and model routing (ModelSelectionProcessor) |
| `src/mastra/agents/docker-classifier-agent.ts` | Changelog summariser: no tools; summaries and concerns only |
| `src/utils/update-rules.ts` | Rule-based safe / reviewFirst / skip classification and version normalisation |
| `src/mastra/workflows/docker-update-cycle-workflow.ts` | Check workflow (deterministic steps; LLM only summarises changelogs) |
| `src/mastra/workflows/docker-apply-updates-workflow.ts` | 3-step apply workflow: preflight → mutate → verify |
| `src/mastra/workflows/docker-cron-workflow.ts` | Daily schedule (18:00 UTC): runs the check workflow directly |
| `src/mastra/workflows/post-update-watchdog-workflow.ts` | Workflow for watchdog wakes (one-off schedules + 30-min heartbeat schedule), with a flow gate |
| `src/mastra/agents/watchdog-agent.ts` | Watchdog brain: gpt-6.1-terra, no tools, verdict + next-check delay |
| `src/mastra/workflows/monitor-agents-workflow.ts` | Workflow for all monitor agents (one-off schedules + 30-min heartbeat schedule), with a flow gate |
| `src/mastra/agents/monitor-agent.ts` | Shared monitor brain: gpt-6.1-terra, no tools, alert or let go |
| `src/autonomy/monitor.ts`, `src/autonomy/monitors/` | Generic monitor runner; one file per monitor agent |
| `src/autonomy/` | Event-driven agent plumbing: limits (`config.ts`), budgets and spend log (`budget.ts`), self-scheduling as one-off Mastra schedules (`schedule.ts`), flow gate (`flow-gate.ts`), presence message (`presence.ts`), the watchdog (`watchdog.ts`) and its check for updates made outside the bot (`outside-updates.ts`) and the daily reminder of containers left off (`stopped-containers.ts`) |
| `src/learned/` | Learned schedules: runner (nightly, weekly), window rules, calendar writer, status, use cases (`use-cases/`) |
| `src/integrations/home-assistant/` | HA client with per-use-case write policy; one-shot websocket for calendar deletes |
| `src/integrations/homedata/` | Read-only SQL over the HomeData archive, and the learner API client |
| `src/mastra/workflows/learned-schedules-workflow.ts` | Nightly and weekly schedules for the learned schedules |
| `src/mastra/tools/docker-tools.ts` | All Unraid/registry/GitHub tool definitions |
| `src/utils/discord-tools.ts` | Discord embed builders for update and apply reports |
| `src/utils/discord-bot.ts` | Discord REST API helpers (postMessage, editMessage, buttons) |
| `src/utils/discord-pending.ts` | Read/write/expire pending approval state |
| `src/mastra/storage.ts` | Composite storage: LibSQL (SQLite) for memory threads, workflow state and schedules, DuckDB for traces and cost/token metrics (30-day retention) |
| `src/scripts/register-discord-commands.ts` | One-shot slash command registration script |

## Technology choices

| Technology | Why |
|---|---|
| **Mastra** | Agent framework: handles LLM calls, Memory, tool routing, observability, workflow orchestration |
| **Mastra schedules** | Built-in cron and one-off scheduling, stored in the same LibSQL database; no extra service to run |
| **LibSQL / SQLite** | Zero-config local storage for Memory, workflow state and schedules — file on disk, no separate DB process |
| **DuckDB** | Embedded store for traces and metrics (`mastra-observability.duckdb` next to `mastra.db`). LibSQL keeps traces but can't answer metric queries, which the chat cost limits and Studio's Metrics page need. Mastra calls DuckDB a development store; its concerns (ephemeral disks, high volume) don't apply to one process with a persistent `/data` volume |
| **Discord Bot API + Gateway** | One outbound Gateway connection (Mastra Channels, `@chat-adapter/discord`) carries messages, slash commands and button clicks; REST (bot token) posts reports and buttons. No public endpoint needed |
