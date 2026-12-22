# homelab-mastra

A [Mastra](https://mastra.ai/) AI agent that manages Docker container updates on an Unraid homelab server and communicates via a dedicated Discord channel.

## What it does

- **Checks for Docker updates** — queries the Unraid GraphQL API, checks Docker Hub / GHCR registries, fetches GitHub release notes
- **Classifies each update** with fixed rules: `safeToUpdate` (auto-applies), `reviewFirst` (needs your approval: major bumps, databases, breaking-change notes) or `skip` (pre-releases, containers without an Unraid template). An LLM summarises changelogs and can flag concerns, which only ever move an update to `reviewFirst`
- **Posts results to Discord** — colour-coded embeds with per-container approval buttons for anything flagged for review
- **Listens to your messages** — you can have a natural language conversation with the agent directly in the Discord channel; it remembers the last check and can apply updates on your say-so
- **Runs on a schedule** — a Mastra schedule fires daily at 18:00 UTC (11:00 AM MST); safe updates apply automatically, review items appear in Discord waiting for you

## Quick start

```bash
# 1. Install dependencies
pnpm install

# 2. Copy and fill in env vars
cp .env.example .env
# edit .env — see docs/setup.md for what each var does

# 3. Start Mastra (also runs the scheduler). Keep Discord off locally:
#    the prod bot is the only bot, and two copies would both answer.
DISCORD_GATEWAY=off pnpm dev
```

Mastra Studio opens at [http://localhost:4111](http://localhost:4111). In production (Docker), Studio is at `/studio` and requires a JWT bearer token — see [docs/setup.md §Studio access](docs/setup.md#studio-access).

Discord needs no Funnel or open port: the bot connects out to Discord's Gateway. Leave the Discord app's **Interactions Endpoint URL** empty — see [docs/setup.md](docs/setup.md).

## Register Discord slash commands

Run once (or any time you add or change a command):

```bash
# Guild-scoped, instant (recommended)
TOKEN=<unraid-bot-token> APP_ID=<unraid-app-id> make register-prod-guild

# Global, ~1h propagation
TOKEN=<unraid-bot-token> APP_ID=<unraid-app-id> make register-global
```

> **Tip:** Use the GitHub Copilot prompt for prod registration — open Command Palette → `Chat: Run Prompt` → **Register Prod Discord Slash Commands**. It walks you through credentials, shows the exact command, and waits for your approval before running.

> **Before registering:** The bot must be invited to the server first via the OAuth2 URL Generator — otherwise you'll get `403 Forbidden: Missing Access`. See [docs/setup.md §Discord setup](docs/setup.md#2-discord-setup).

Available slash commands:

| Command | What it does |
|---|---|
| `/docker-check` | Triggers a full update check + auto-applies safe updates |
| `/clear` | Deletes all messages in the channel and resets bot memory |

You can also just **type in the channel** — the bot reads every message and responds like a chat interface.

## Project layout

```
src/
  mastra/
    index.ts                    # Mastra instance, routes, gateway startup
    storage.ts                  # LibSQL (SQLite) storage adapter
    agents/
      docker-classifier-agent.ts  # Summarises changelogs, flags concerns (no tools)
      docker-manager-agent.ts     # Chat agent: orchestrates check + apply workflows
    workflows/
      docker-update-cycle-workflow.ts   # Check: list → registry → changelog → classify → auto-apply safe
      docker-apply-updates-workflow.ts  # Apply: preflight → update → verify
      docker-cron-workflow.ts     # Mastra schedule (daily 18:00 UTC) → runs the check workflow directly
    tools/
      docker-tools.ts             # Unraid API, Docker registry, GitHub release tools
  server/
    discord-channel.ts          # Discord via Mastra Channels: chat, slash commands, buttons (Gateway)
    discord-commands.ts         # What slash commands and approval buttons do
  utils/
    discord-tools.ts            # Discord embed formatters (update report, apply report)
    discord-bot.ts              # Discord REST API helpers (post, edit, buttons)
    discord-pending.ts          # Pending approval state (JSON file, 24h TTL)
  scripts/
    register-discord-commands.ts  # One-shot slash command registration
```

## Development workflow

All changes go through a pull request to `main`. Run the same checks CI runs before pushing:

```bash
pnpm lint
pnpm typecheck
pnpm test
```

CI (`.github/workflows/ci.yml`) runs on every PR. **Lint**, **Typecheck**, **Unit & integration tests**, **Mastra build** and **Docker image build** must all pass before a PR can merge. Merging deploys to prod automatically (`.github/workflows/deploy.yml`).

## Build & Deploy

A `Makefile` drives the build and release workflow. Run `make help` to see all targets.

### Building and pushing the image

```bash
make push    # multi-platform build (arm64 + amd64) → Docker Hub
make build   # local build only (faster, for dev/testing)
```

You don't need `make push` to deploy: merging to `main` builds, pushes and deploys the image (see below). `make push` is for publishing a multi-platform image (ARM64 + AMD64) by hand.

### Registering slash commands

See the [Register Discord slash commands](#register-discord-slash-commands) section above.

### GitHub Actions CI/CD

- `.github/workflows/ci.yml`: PR checks (see [Development workflow](#development-workflow)).
- `.github/workflows/deploy.yml`: on push to `main` (or run manually), builds the amd64 image and pushes it to Docker Hub. It then joins the tailnet and SSHes to Tower to trigger the deploy.
  - **Tailscale login:** GitHub OIDC (workload identity federation), so no Tailscale secret is stored. Needs the repo variables `TS_OIDC_CLIENT_ID` and `TS_OIDC_AUDIENCE`, and a `tag:ci` tag in the tailnet policy.
  - **SSH:** the `UNRAID_SSH_KEY` key is a forced command on Tower ([`scripts/tower-deploy.sh`](scripts/tower-deploy.sh), installed by hand at `/mnt/user/appdata/mastra-app/deploy.sh`). It can only fetch `docker-compose.yml` from `main`, check it uses the expected images, then pull and bring the stack up (only changed services restart). The script on Tower is updated by hand when `scripts/tower-deploy.sh` changes. Tower's host key is pinned in the workflow.

Slash commands are still registered by hand (`make register-prod-guild`) when they change.

**Updating the bot on Tower is always this pipeline:** merge to `main`, or run the Build & Deploy workflow by hand to redeploy without a change. Don't use Compose Manager's **Update Stack** on the `mastra-app` stack: it runs the stack under a different compose project name (`mastra_app`) and fails with `The container name "/mastra" is already in use`. See [docs/setup.md](docs/setup.md#updating-to-a-new-image).

## Deploying to Unraid

A `Dockerfile` and `docker-compose.yml` are included. Schedules run inside the mastra container; data is persisted to `/mnt/user/appdata/mastra` on the host. The image is published to Docker Hub — no repo clone needed on Unraid.

**Workflow:**
1. Publish the image: merge to `main` (CI builds and pushes it), or `make push` for a first install
2. Add the stack in Unraid → Compose Manager (paste `docker-compose.yml`, without `override.yml`)
3. Put your secrets in `/mnt/user/appdata/mastra-app/secrets.env` (root-only, `chmod 600`). Keep them off the flash drive. See [docs/setup.md](docs/setup.md#running-on-unraid-docker-compose).
4. Start the stack (first install only; after that CI/CD deploys every merge to `main`)
5. In the Discord Developer Portal, leave **General Information → Interactions Endpoint URL** empty. Slash commands and buttons arrive over the bot's Gateway connection, so nothing on Unraid is public (no Tailscale Funnel).

See [docs/setup.md](docs/setup.md#running-on-unraid-docker-compose) for the full guide.

A `docker-compose.override.yml` is included for local Mac testing — Docker Compose auto-merges it and uses `./data` instead of the Unraid path.

## Further reading

- [docs/setup.md](docs/setup.md) — full setup guide for every service and Docker deployment
- [docs/architecture.md](docs/architecture.md) — how all the pieces connect
