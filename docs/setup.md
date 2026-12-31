# Setup Guide

Everything you need to get the stack running from scratch. Follow the sections in order — each service depends on the previous one being configured.

## Prerequisites

- **Node.js ≥ 22.13** and **pnpm** installed
- An **Unraid** server with the [Unraid API](https://docs.unraid.net/unraid-api/introduction/) enabled
- A **Discord** account with Developer Mode on (User Settings → Advanced → Developer Mode)
- **Tailscale** installed on the machine running Mastra (for exposing the server to Discord)

---

## 1. Environment variables

```bash
cp .env.example .env
```

Fill in `.env`. Every variable is described below.

### OpenAI

| Variable | Description |
|---|---|
| `OPENAI_API_KEY` | API key from [platform.openai.com/api-keys](https://platform.openai.com/api-keys). The classifier agent uses `gpt-6.1-terra`; the manager agent uses `gpt-5.2`, or `gpt-6.1-terra` for plain read-only questions. The router that decides this calls OpenAI's decisions endpoint with `gpt-6-luna`; if the key can't use it, every message stays on `gpt-5.2`. |
| `OWNER_TIME_ZONE` | Optional. Your IANA time zone, default `America/Denver`. The chat (manager) agent is told the current time in this zone (refreshed at most every 15 minutes) through Mastra's `TimeSignalProvider`; it uses it to turn "mute this for a week" into an end time. An invalid name logs a warning and falls back to the default. |

### Unraid API

| Variable | Description |
|---|---|
| `UNRAID_API_URL` | GraphQL endpoint: `http://<unraid-ip>/graphql` or `http://unraid.local/graphql`. If using Tailscale, use the Tailscale IP. |
| `UNRAID_API_KEY` | Create at **Unraid UI → Settings → Management Access → API Keys**. Give it a descriptive name like `mastra-bot`. |

### GitHub (optional but recommended)

| Variable | Description |
|---|---|
| `GITHUB_TOKEN` | Personal access token from [github.com/settings/tokens](https://github.com/settings/tokens). No scopes needed for public repos. Raises rate limit from 60 → 5000 req/hr. Without this, heavy checking sessions may hit the limit. |

### Docker Hub (optional)

| Variable | Description |
|---|---|
| `DOCKERHUB_USERNAME` | Docker Hub username. |
| `DOCKERHUB_TOKEN` | Access token from [hub.docker.com/settings/security](https://hub.docker.com/settings/security). Prevents `401 Unauthorized` on anonymous pulls for some images. |
| `DOCKER_UPDATE_REVIEW_ALWAYS` | Optional. Comma-separated container names that always need approval in Discord, even for patch updates (e.g. `immich,homeassistant`). |
| `JACKETT_URL`, `JACKETT_API_KEY` | Optional. When set, a Jackett update that removes indexers only needs approval if one of them is configured in your Jackett (read through its API). Unset means any removal needs approval. |
| `JELLYFIN_URL`, `JELLYFIN_API_KEY` | Optional. When set, Jellyfin isn't restarted while someone is watching; it's tried again at the next daily check. |
| `DOCKER_REBUILD_DAYS` | Optional. Days that rebuild-only updates (same app version, new image) are applied: `sun` (default), `sat,sun`, or `daily`. Updates that change the app version apply every day. |

### Discord bot

| Variable | Description |
|---|---|
| `DISCORD_BOT_TOKEN` | Bot token — see [Discord setup](#2-discord-setup) below. |
| `DISCORD_APP_ID` | Application ID from the Discord Developer Portal **General Information** page. |
| `DISCORD_PUBLIC_KEY` | Public Key from **General Information** — used to verify interaction signatures. Required: without it Discord isn't started. |
| `DISCORD_CHANNEL_ID` | Right-click the target channel in Discord → **Copy Channel ID**. The bot posts here and listens for messages. |
| `DISCORD_GATEWAY` | Optional. `off` starts Mastra without any Discord connection (tests set this). |
| `DISCORD_APPROVER_IDS` | Optional but recommended. Comma-separated Discord user ids allowed to click the **Apply** buttons and to `/agents pause` / `resume` (Developer Mode → right-click your name → **Copy User ID**). Unset means anyone who can see the channel can approve updates. |

### Event-driven agents

| Variable | Description |
|---|---|
| `AGENT_DAILY_BUDGET_USD` | Optional. Spend cap for all event-driven agents together per UTC day, estimated from token usage. Default `1`. When it's reached, agents keep watching with rules only (no LLM) until 00:00 UTC, and one alert is posted. Set the OpenAI project budget above this as a last resort. |
| `AGENT_STATE_PATH` | Optional. Where budgets, pending wakes and watches are kept. Default: `agent-state.json` next to `discord-pending.json` (prod: `/data/agent-state.json`). |
| `APPDATA_BACKUP_LOG_PATH` | Optional. The Appdata Backup plugin's run log, read to say "updated by Appdata Backup" for containers updated outside the bot. Default: `/host/appdata-backup/ab.log` (`docker-compose.yml` mounts Tower's `/tmp/appdata.backup` there, read only). Missing = such updates are reported as "not the bot". |
| `KEEP_STOPPED_CONTAINERS` | Optional. Comma-separated containers kept off on purpose, left out of the daily "not running" reminder. Default: `code,iperf3`. Setting it replaces the default. |
| `REGISTRY_CACHE_PATH` | Optional. Where the update check keeps registry lookups that never change, so a restart doesn't refetch every manifest. Default: `registry-cache.json` next to `discord-pending.json` (prod: `/data/registry-cache.json`). |

### Chat cost limits

| Variable | Description |
|---|---|
| `CHAT_DAILY_BUDGET_USD` | Optional. What all chat in the Discord channel may cost in any rolling 24 hours. Default `2`. One heads-up is posted at 80%; at the limit the bot answers chat messages with a short "budget used" note until older spend leaves the window. Slash commands, buttons, the daily check and the monitor agents aren't affected. |
| `CHAT_TURN_BUDGET_USD` | Optional. What one chat message (all its steps) may cost. Default `0.5`. Stops a runaway tool loop. |
| `CHAT_MODEL_ROUTING` | Optional. `off` keeps every chat message on `gpt-5.2`. |
| `OBSERVABILITY_DB_PATH` | Optional. DuckDB file for traces and cost metrics. Default: `mastra-observability.duckdb` next to the LibSQL file (prod: `/data/mastra-observability.duckdb`). |

The limits read the cost Mastra estimates from each model call's token usage (its own price table), so
they're approximate: metrics are written in batches, and a fast run can go slightly past a limit before
it shows up.

Each monitor agent runs once its variables are set; until then `/agents` shows it as "not set up".

| Agent | Variables |
|---|---|
| Tower sentinel, backup verifier | `UNRAID_API_URL`, `UNRAID_API_KEY` (already set). Backup verifier, optional: `BACKUP_SHARE_PATTERN` (default `^ab_(\d{8})_(\d{6})$`), `BACKUP_MAX_AGE_DAYS` (default `18`). |
| Media pipeline doctor | Any of `RADARR_URL` + `RADARR_API_KEY`, `SONARR_URL` + `SONARR_API_KEY` (Settings → General → API Key), `JELLYFIN_URL` + `JELLYFIN_API_KEY` (already set). |
| Network watcher | `UNIFI_URL` (the console, e.g. `https://192.168.1.1`), `UNIFI_API_KEY` (UniFi Network → Settings → Control Plane → Integrations), optional `UNIFI_SITE`, and `UNIFI_VERIFY_TLS=false` if the console uses its self-signed certificate. |
| Home Assistant experiment | `HOME_ASSISTANT_ACCESS_TOKEN` (already set) and `HOME_ASSISTANT_URL`, which defaults to the origin of `HOME_ASSISTANT_MCP_URL`. |

### Learned schedules (Home Assistant from learned usage)

See [architecture → Flow 7](architecture.md#flow-7-learned-schedules-home-assistant-from-learned-usage). Each use case runs once these are set; until then `/agents` shows it as "not set up".

| Variable | Description |
|---|---|
| `HA_AUTOMATION_TOKEN` | Long-lived token of a dedicated **non-admin** HA user (e.g. `mastra-automation`): HA → Settings → People → add user, *Administrator* off; sign in as it → Profile → Security → Long-lived access tokens. Not the experiment's token. |
| `HA_AUTOMATION_URL` | Optional; defaults to `HOME_ASSISTANT_URL`. |
| `LEARNER_URL`, `LEARNER_TOKEN` | The HomeData learner on the `homedata` network, e.g. `http://homedata-learner:8080`; the token only if the learner requires one. |
| `HOMEDATA_PG_URL` | `postgres://mastra_ro:<password>@homedata-timescaledb:5432/homedata`. The role is created by shaplabs-homedata (group `homedata_read`, read only). |
| `LEARNED_RECIRC_MODE` | `shadow` (default), `live` or `off`. |

In Home Assistant, per use case:
1. A **Local Calendar** with the use case's entity id (recirculation: `calendar.recirc_preheat`).
2. For live mode only, an automation that acts on it (recirculation: `automation.recirc_preheat_from_calendar`, while an event of `calendar.recirc_preheat` is on: press `button.navien_hot_button` at its start and again every ~15 min until it ends, since a window means "keep the pipes hot from start to end"). The learner's database role `mastra_ro` and its password come from shaplabs-homedata's one-time SQL (`docs/one-time/2026-12-12-learner-and-mastra-roles.sql`); the password ends up in `/mnt/user/appdata/HomeData/secrets/mastra_ro_password` on Tower. Keep it **off** in shadow mode: the nightly run reports it if it's on.

The container joins the external `homedata` Docker network (docker-compose.yml); it must exist before a deploy (it does on Tower, created by the HomeData stack).

### Mastra

| Variable | Description |
|---|---|
| `MASTRA_JWT_SECRET` | A 256-bit hex secret used to sign and verify JWT tokens. Generate one with `openssl rand -hex 32`. Guards all `/api/*` routes — the Discord route is public. See [Studio access](#studio-access) for how to generate a bearer token. |

---

## 2. Discord setup

### Create the app and bot

1. Go to [discord.com/developers/applications](https://discord.com/developers/applications) → **New Application**
2. Name it (e.g. "Mastra Bot"), create it
3. **General Information** tab → copy **Application ID** → `DISCORD_APP_ID`
4. **General Information** tab → copy **Public Key** → `DISCORD_PUBLIC_KEY`
5. **Bot** tab → **Reset Token** → copy it → `DISCORD_BOT_TOKEN`
6. **Bot** tab → **Privileged Gateway Intents** → turn on **Message Content Intent**
   > ⚠️ Without this, the bot receives message events but `content` is always empty — the chat interface won't work.

### Invite the bot to your server

> **This step is required before slash command registration.** Skipping it causes `403 Forbidden: Missing Access` when registering commands.

1. **OAuth2 → URL Generator** in the Discord Developer Portal
2. Scopes: `bot`, `applications.commands`
3. Bot Permissions: `Send Messages`, `Read Message History`, `Embed Links`, `Use Slash Commands`
4. Copy the generated URL, open it in a browser, and select your server

If you ever need to change permissions: regenerate the URL with the new permissions selected and visit it again — Discord updates the bot's role in your server immediately. You need to be a server admin to authorize new permissions; removing permissions can be done directly in Server Settings → Roles instead.

### Register slash commands

Use the Makefile targets — run any time you add or change a command:

```bash
# Instant, guild-scoped (recommended)
# Pass the bot's credentials inline; DISCORD_GUILD_ID (your server) is read from .env
TOKEN=<unraid-bot-token> APP_ID=<unraid-app-id> make register-prod-guild

# Global (~1h propagation, only needed for public bots)
TOKEN=<unraid-bot-token> APP_ID=<unraid-app-id> make register-global
```

> **Easiest way for prod:** Use the GitHub Copilot prompt — open Command Palette → `Chat: Run Prompt` → **Register Prod Discord Slash Commands**. It asks for your token and app ID, shows the exact command, and waits for approval before executing.

Registration is idempotent — safe to re-run after adding or changing commands. Re-run any time you modify `src/scripts/register-discord-commands.ts`.

### One bot

There is one Discord app, the prod bot on Unraid. Don't log in with its token from a second process (for example `pnpm dev` with the token in `.env`): both would receive every message and both would answer. Run local dev with `DISCORD_GATEWAY=off`.

### Interactions arrive over the Gateway

Slash commands and button clicks come in over the same Gateway connection Mastra holds for chat. That only works while the app has **no Interactions Endpoint URL**: if one is set, Discord sends interactions there instead and the bot never sees them.

- **General Information → Interactions Endpoint URL**: leave it **empty** (for an existing app, clear the field and save).

---

## 3. Nothing public (no Tailscale Funnel)

Nothing needs to be reachable from the internet. Chat, slash commands and button clicks all use the outbound Discord Gateway, schedules run inside Mastra, and Studio is for you on your LAN or tailnet. Older versions published `/discord` through Tailscale Funnel; if a machine still has that, turn it off:

```bash
tailscale funnel status
tailscale funnel --https=8443 --set-path=/discord off   # or without --https=8443 for a dev machine
```

---

## 4. Schedules (built into Mastra)

Nothing to install or run: Mastra's built-in scheduler starts with `pnpm dev`
and the built server, and keeps its schedules in the same LibSQL database
(`mastra.db`). See [architecture: how the schedules work](architecture.md#how-the-schedules-work)
for missed ticks, double-run protection and time zones.

The daily check is declared in `src/mastra/workflows/docker-cron-workflow.ts`:

```
cron: '0 18 * * *', timezone: 'UTC'   →   Daily at 18:00 UTC (12:00 PM MDT / 11:00 AM MST)
```

Change it there to adjust the schedule; the next boot updates the stored row.
To see, pause, resume or run a schedule now, open Studio → Workflows →
Schedules (`http://localhost:4111/workflows/schedules` in dev).

Don't set `MASTRA_WORKERS`: it moves scheduled workflows onto Mastra's evented
engine, which this single-process setup doesn't use.

---

## 5. Running the full stack

One process runs everything:

```bash
# Mastra: agent server and scheduler. Discord stays off locally: the prod bot
# is the only bot, and a second copy logged in with its token would also answer.
DISCORD_GATEWAY=off pnpm dev
```

Once it is up:
- Studio at `http://localhost:4111`: chat with the agents, run workflows, see schedules
- The daily check fires automatically at 18:00 UTC. **Careful:** with the real Unraid API settings in `.env`, that local check really auto-applies safe updates on Tower, alongside the one prod runs. Leave the Unraid settings out of a local `.env` unless you mean to run against Tower.
- Discord chat, `/docker-check` and buttons are tested against the prod bot after a deploy; the integration tests cover them in CI

---

## Studio access

Mastra Studio is a web dashboard for inspecting agents, workflow runs (including every agent wake) and traces. In **dev mode** (`pnpm dev`) it opens without a login at [http://localhost:4111](http://localhost:4111). In **production** (Docker / `mastra start`) it is served at `/studio` and needs a login.

### How it's secured

Studio and the API use separate auth providers (`src/server/studio-auth.ts`):

| Who | Provider | Credential |
|---|---|---|
| Studio (requests with `x-mastra-client-type: studio`) | Mastra `SimpleAuth` | `MASTRA_STUDIO_TOKEN` |
| Everything else under `/api/*` (scripts, Glance, curl) | `MastraJwtAuth` | a JWT signed with `MASTRA_JWT_SECRET` |

Why two: since `@mastra/core` 1.6, Studio only opens when `/api/auth/capabilities` returns a logged-in user, and for third-party providers like `MastraJwtAuth` that requires a Mastra Enterprise license. `SimpleAuth` is exempt. Studio requests never fall back to the JWT provider.

### Logging in

1. Set `MASTRA_STUDIO_TOKEN` (32+ characters) in the env file and recreate the container:
   ```bash
   openssl rand -hex 32
   ```
   Unset or too short = Studio stays locked ("Authentication Required").
2. Open `http://<host>:4111/studio`, and paste the token as the **password** (the email field is ignored).
3. A cookie keeps you signed in for 24 hours.

Or skip the login box with a bookmark: `http://<host>:4111/studio?auth_header=Bearer%20<token>`. Studio reads the token, sends it on every request in that tab, and removes it from the address bar. It isn't saved anywhere, so keep the bookmark private.

### API tokens (JWT)

For scripts calling `/api/*`, sign an HS256 JWT with `MASTRA_JWT_SECRET`. No dependency needed:

```bash
node -e '
const c=require("crypto"),b=o=>Buffer.from(JSON.stringify(o)).toString("base64url"),n=Math.floor(Date.now()/1000);
const h=b({alg:"HS256",typ:"JWT"}),p=b({sub:"my-script",iat:n,exp:n+365*86400});
console.log(h+"."+p+"."+c.createHmac("sha256",process.env.MASTRA_JWT_SECRET).update(h+"."+p).digest("base64url"))'
```

Send it as `Authorization: Bearer <jwt>`.

### Docker / Unraid

In the Docker Compose deployment, Studio is at `http://<unraid-ip>:4111/studio`; `MASTRA_STUDIO_PATH` is set by `docker-compose.yml`. Put `MASTRA_STUDIO_TOKEN` in `/mnt/user/appdata/mastra-app/secrets.env` and recreate `mastra`.

---

## Data files

The app writes two local files at the project root:

| File | Description |
|---|---|
| `mastra.db` | SQLite database (LibSQL). Stores agent memory threads, traces, and workflow state. |
| `discord-pending.json` | Pending approval state for review-first containers. Entries expire after 7 days. |
| `registry-cache.json` | Registry lookups that never change (manifest → config digest, config → version label), at most 2000 of each. Safe to delete: the next check refetches them. |
| `logs/docker-updates.log` | Update run log (JSON lines): each check's decisions, registry request counts and rate limits, and each container's apply result. Rotates itself at 1 MB and keeps 5 files. Override with `UPDATE_LOG_PATH`. |

All are safe to delete to reset state. They are gitignored.

In Docker these live in `/data`, i.e. `/mnt/user/appdata/mastra/` on Tower. The same events are printed to `docker logs mastra` as `[docker-update] ...` lines, but those are lost whenever the container is recreated (every deploy), so the file is the one to read for past runs:

```bash
tail -n 50 /mnt/user/appdata/mastra/logs/docker-updates.log
```

---

## Running on Unraid (Docker Compose)

The image is published to Docker Hub (`o0atomos0o/mastra-app:latest`) and supports both `linux/amd64` (Unraid) and `linux/arm64` (Mac). No repo clone is needed on Unraid — Compose Manager pulls the image directly.

### Prerequisites

- Unraid's **Docker Compose** plugin (Community Applications → search "Compose Manager")
- Tailscale installed and authenticated on the Unraid host
- A filled-in `.env` file

### Steps

**1. Get the image published.** The **Build & Deploy** GitHub Actions workflow builds and pushes it on every merge to `main` (see [CI/CD](#cicd)). For a first install before CI is wired up, `make push` from your machine does the same.

**2. Create the data directory on Unraid** (once):

```bash
mkdir -p /mnt/user/appdata/mastra
```

**3. Set up Compose Manager:**

- Unraid → Docker → **Compose Manager** → **Add New Stack**
- Name the stack exactly `mastra-app` (must match the Compose Manager project directory)
- Paste the contents of `docker-compose.yml` into the editor (**not** `docker-compose.override.yml` — that's for Mac only)
  - Clear any pre-populated content in the editor before pasting
- Save the stack

**4. Add your secrets file** in appdata, readable by root only:

```bash
mkdir -p /mnt/user/appdata/mastra-app
install -m 600 -o root -g root /dev/null /mnt/user/appdata/mastra-app/secrets.env
# then fill it in (same variables as .env.example)
```

Don't keep secrets in the Compose Manager project directory on the flash drive (`/boot/config/...`). The flash drive is FAT32, so file permissions don't apply, and the `flash` SMB share can expose it on the network. `docker-compose.yml` reads `/mnt/user/appdata/mastra-app/secrets.env` by default. For a local run, point it at your repo `.env` with `MASTRA_ENV_FILE=.env docker compose up`.

(`DATABASE_URL` and `DISCORD_PENDING_PATH` are set automatically by `docker-compose.yml` — don't include them in `.env`.)

**5. Start the stack** in Compose Manager (first install only; from then on CI/CD deploys it, see [Updating to a new image](#updating-to-a-new-image)).

**6. Leave the Discord Interactions Endpoint URL empty.** In the Discord Developer Portal → your Unraid app → **General Information**, the field must be blank. Slash commands and buttons then arrive over the bot's Gateway connection, and nothing on Unraid is public.

**7. Register slash commands for the Unraid bot** (from Mac):

```bash
TOKEN=<unraid-bot-token> APP_ID=<unraid-app-id> make register-prod-guild
```

Or use the GitHub Copilot prompt: Command Palette → `Chat: Run Prompt` → **Register Prod Discord Slash Commands** — it walks you through credentials and runs the command for you.

Remember to invite the bot to the server via OAuth2 URL Generator first (see [Discord setup](#2-discord-setup)).

### Updating to a new image

Updates go through CI/CD, never through Compose Manager. Merge to `main` (or run the **Build & Deploy** workflow by hand in GitHub Actions): it builds and pushes the image, then has Tower pull it and bring the stack up. See [CI/CD](#cicd).

Don't use Compose Manager's **Update Stack** (or Compose Up) for this stack. The deploy runs it as the compose project `mastra-app`, and Compose Manager runs it under its own project name (`mastra_app`). It then sees a stack with no containers, tries to create a second container named `mastra`, and fails with `The container name "/mastra" is already in use`. The running container is left as it was, plus an empty `mastra_app_default` network you can remove with `docker network rm mastra_app_default`.

### Environment variables in Docker

These variables are automatically set by `docker-compose.yml` and override anything in `.env`:

| Variable | Value in Docker | Description |
|---|---|---|
| `DATABASE_URL` | `file:/data/mastra.db` | SQLite path inside the container; traces and metrics go to `/data/mastra-observability.duckdb` next to it |
| `DISCORD_PENDING_PATH` | `/data/discord-pending.json` | Pending approval state path |

The `/data` directory inside the container is mounted from `/mnt/user/appdata/mastra` on the host.

### Local Mac testing

A `docker-compose.override.yml` is included that overrides the image source to build from local source and uses `./data` for storage:

```bash
# On Mac — docker-compose.override.yml is auto-merged
make build      # builds local image
docker compose up
```

Create `./data/` first (or let Docker create it on first run).

---

## CI/CD

Every change goes through a PR to `main`.

- `.github/workflows/ci.yml` runs on each PR: lint, typecheck, tests, Mastra build and Docker image build. All are required to merge.
- `.github/workflows/deploy.yml` runs on each push to `main` that touches the app (`src/`, `Dockerfile`, `package.json`, `pnpm-lock.yaml`, `docker-compose.yml`, the workflow itself), or by hand (**Run workflow**). It builds and pushes `o0atomos0o/mastra-app:latest`, joins the tailnet and calls Tower's deploy script ([`scripts/tower-deploy.sh`](../scripts/tower-deploy.sh)), which fetches `docker-compose.yml` from `main`, pulls and runs `docker compose up -d` as the project `mastra-app`.
- A docs-only merge doesn't deploy. To redeploy without a code change, run the workflow by hand.

Still done by hand:

| Target | What it does |
|---|---|
| `make register-prod-guild` | Register slash commands guild-scoped, instant (Unraid prod bot). Re-run when slash commands change |
| `make register-global` | Register slash commands globally, ~1h propagation (rarely needed) |
| `make build` | Build locally for the current platform only (dev/testing) |
| `make push` | Build and push the multi-platform image from your machine. Not needed for deploys; CI does it |

> **Tip:** Use the GitHub Copilot prompt for prod registration — Command Palette → `Chat: Run Prompt` → **Register Prod Discord Slash Commands**.
