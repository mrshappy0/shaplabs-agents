# AGENTS.md

This document provides guidance for AI coding agents working in this repository.

## CRITICAL: Mastra Skill Required

**BEFORE doing ANYTHING with Mastra code or answering Mastra questions, load the Mastra skill FIRST.**

See [Mastra Skills section](#mastra-skills) for loading instructions.

## Project Overview

This is a **Mastra** homelab automation project written in TypeScript. It manages Docker container updates on an Unraid server and communicates through a dedicated Discord channel.

**Stack:** Mastra (incl. built-in schedules, and Channels for Discord) · LibSQL/SQLite (storage) · DuckDB (traces and cost metrics) · Discord Bot API + Gateway (`@chat-adapter/discord`) · Tailscale Funnel (legacy interactions endpoint) · OpenAI (gpt-5.2 / gpt-5-mini)

See [docs/architecture.md](docs/architecture.md) for how the pieces connect.
See [docs/setup.md](docs/setup.md) for environment variables and service configuration.

## Commands

Use these commands to interact with the project.

### Installation

```bash
pnpm install
```

### Development

One process runs everything:

```bash
# Mastra: agent server + Discord Gateway (chat, slash commands, buttons) + scheduler
pnpm dev
```

Run local dev with `DISCORD_GATEWAY=off` (Studio, workflows and schedules only): there is one Discord bot, the prod one, and a second process logged in with its token would answer in the channel too. Discord needs nothing public: the Gateway is an outbound connection. The Discord app must have **no Interactions Endpoint URL** (see docs/setup.md), or Discord sends slash commands and button clicks to that URL instead.

Mastra Studio: [http://localhost:4111](http://localhost:4111)
Schedules: Studio → Workflows → Schedules ([http://localhost:4111/workflows/schedules](http://localhost:4111/workflows/schedules))

### Register Discord slash commands

```bash
# Guild-scoped, instant (recommended)
TOKEN=<unraid-bot-token> APP_ID=<unraid-app-id> make register-prod-guild
```

Or use the GitHub Copilot prompt for prod: Command Palette → `Chat: Run Prompt` → **Register Prod Discord Slash Commands** — it asks for credentials, shows the exact command, and waits for approval.

Re-run whenever you add or change a slash command in `src/scripts/register-discord-commands.ts`. `DISCORD_GUILD_ID` is read from `.env`.

### Checks (run before opening a PR)

```bash
pnpm lint        # ESLint (typescript-eslint recommended)
pnpm typecheck   # tsc --noEmit, includes tests
pnpm test        # Vitest: test/unit + test/integration
```

All changes go through a PR to `main`. CI (`.github/workflows/ci.yml`) runs Lint, Typecheck, Unit & integration tests, Mastra build and Docker image build; all five are required to merge. Merging to `main` deploys to prod via `deploy.yml`.

Tests never make real network calls: `test/setup.ts` replaces `fetch` with a stub that throws, and tests opt in to HTTP with `mockFetch()` from `test/helpers/fetch-mock.ts`. Integration tests run real tools, the real Discord channel handlers (chat, slash commands, buttons) and real workflows end to end, with only HTTP mocked. LLM calls are not exercised in CI.

### Build

In order to build a production-ready server, run the `build` script:

```bash
pnpm build
```

## Project Structure

Folders organize your agent's resources, like agents, tools, and workflows.

| Folder | Description |
|---|---|
| `src/mastra` | Entry point for all Mastra-related code and configuration. |
| `src/mastra/agents` | Define and configure your agents — their behavior, goals, and tools. |
| `src/mastra/workflows` | Define multi-step workflows that orchestrate agents and tools together. |
| `src/mastra/tools` | Create reusable tools that your agents can call. |
| `src/mastra/public` | (Optional) Contents are copied into the `.build/output` directory during the build process, making them available for serving at runtime. |

### Top-level files

Top-level files define how your Mastra project is configured, built, and connected to its environment.

| File | Description |
|---|---|
| `src/mastra/index.ts` | Central entry point where you configure and initialize Mastra. |
| `.env.example` | Template for environment variables — copy and rename to `.env` to add your secret keys. |
| `package.json` | Defines project metadata, dependencies, and available npm scripts. |
| `tsconfig.json` | Configures TypeScript options such as path aliases, compiler settings, and build output. |

### This project's files

| Path | Description |
|---|---|
| `src/mastra/index.ts` | Mastra instance, server config, auth, custom routes |
| `src/server/discord-channel.ts` | Discord via Mastra Channels (on `docker-manager-agent`): chat, Gateway slash commands and buttons, adapter hardening |
| `src/server/discord-commands.ts` | Slash command and approval button logic (called from `discord-channel.ts`) |
| `src/mastra/storage.ts` | Composite storage: LibSQL (SQLite) for memory, workflows and schedules, DuckDB for observability (traces, cost metrics) |
| `src/mastra/agents/` | `docker-manager-agent` (orchestrator, has Memory; cost limits and model routing in `chat-cost-control.ts`), `docker-classifier-agent` (LLM-only, no tools), `watchdog-agent` (post-update watchdog brain, no tools), `monitor-agent` (shared brain of the monitor agents, no tools) |
| `src/mastra/workflows/` | `docker-update-cycle-workflow` (check), `docker-apply-updates-workflow` (apply), `docker-cron-workflow` (daily Mastra schedule) |
| `src/mastra/tools/` | Docker/Unraid/GitHub tool definitions |
| `src/utils/` | Discord embed builders, Discord REST helpers, pending approval state |
| `src/learned/` | Learned schedules: HA calendars planned nightly from learned usage (HomeData learner), scored, weekly report. Use cases in `use-cases/`; HA and HomeData clients in `src/integrations/`. See docs/architecture.md → Flow 7 |
| `src/autonomy/` | Event-driven agents ("cheap senses, expensive brain"): budgets, self-scheduling, presence message, post-update watchdog, the generic monitor runner and the monitor agents (`monitors/`). See `docs/design-event-driven-agents.md` |
| `src/scripts/register-discord-commands.ts` | One-shot Discord slash command registration |
| `docs/setup.md` | Full setup guide |
| `docs/architecture.md` | System architecture and request flows |

## Key conventions

- **Shared memory thread**: all triggers (chat, `/docker-check`, cron) use `resource: 'discord'` + `thread: 'discord-{channelId}-chat'` so the agent has continuous context across all entry points
- **Always verify Mastra APIs** against embedded docs (`node_modules/@mastra/*/dist/`) — APIs change frequently
- **Scheduling** is Mastra's built-in scheduler: recurring runs are the `schedule` field on a workflow (always with `timezone: 'UTC'`); agent wakes are one-off `mastra.schedules` rows (`src/autonomy/schedule.ts`). Never set `MASTRA_WORKERS` (it switches scheduled workflows to the evented engine). See docs/architecture.md → "How the schedules work"
- **`pnpm`** is the package manager (not `npm`)
- **`.env`** is never committed — copy `.env.example` and fill it in
- **`mastra.db`**, **`mastra-observability.duckdb`**, **`discord-pending.json`** and **`registry-cache.json`** are local runtime files at the project root — gitignored, safe to delete to reset state

## Mastra Skills

Skills are modular capabilities that extend agent functionalities. They provide pre-built tools, integrations, and workflows that agents can leverage to accomplish tasks more effectively.

This project has skills installed for the following agents:

- Github Copilot

### Loading Skills

1. **Load the Mastra skill FIRST** - Use `/mastra` command or Skill tool
2. **Never rely on cached knowledge** - Mastra APIs change frequently between versions
3. **Always verify against current docs** - The skill provides up-to-date documentation

**Why this matters:** Your training data about Mastra is likely outdated. Constructor signatures, APIs, and patterns change rapidly. Loading the skill ensures you use current, correct APIs.

Skills are automatically available to agents in your project once installed. Agents can access and use these skills without additional configuration.

## Resources

- [Mastra Documentation](https://mastra.ai/llms.txt)
- [Mastra .well-known skills discovery](https://mastra.ai/.well-known/skills/index.json)
