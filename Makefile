IMAGE := o0atomos0o/mastra-app:latest

.PHONY: push build register-prod-guild register-global help

help:
	@echo "Usage: make <target>"
	@echo ""
	@echo "  push              Build amd64 image and push to Docker Hub (manual)"
	@echo "  build             Build image locally for the current platform only (dev)"
	@echo "  register-prod-guild Register slash commands guild-scoped — instant (Unraid prod bot)"
	@echo "                      Pass credentials inline: TOKEN=... APP_ID=... make register-prod-guild"
	@echo "  register-global   Register slash commands globally — ~1h propagation (Unraid prod bot)"
	@echo "                      Pass credentials inline: TOKEN=... APP_ID=... make register-global"
	@echo ""
	@echo "Planned (not yet implemented):"
	@echo "  deploy            Push image + trigger Unraid stack restart via webhook"

# Build for Unraid (amd64) and push to Docker Hub
push:
	docker buildx build --platform linux/amd64 -t $(IMAGE) --push .

# Build locally for the current machine only (faster, for dev testing)
build:
	docker compose build

# Register slash commands guild-scoped (instant) — Unraid prod bot
# Pass the bot's credentials inline so they never have to live in a local .env.
# DISCORD_GUILD_ID (your server ID) is read from .env.
#   TOKEN=MTQ4M... APP_ID=1480302... make register-prod-guild
register-prod-guild:
	DISCORD_BOT_TOKEN=$(TOKEN) DISCORD_APP_ID=$(APP_ID) \
		npx tsx src/scripts/register-discord-commands.ts

# Register slash commands globally (~1h propagation) — Unraid prod bot
# The bot must already be invited to the server via OAuth2 URL Generator first.
# Pass Unraid bot credentials inline so they don't overwrite your .env:
#   TOKEN=MTQ4M... APP_ID=1480302... make register-global
register-global:
	DISCORD_BOT_TOKEN=$(TOKEN) DISCORD_APP_ID=$(APP_ID) DISCORD_GUILD_ID= \
		npx tsx src/scripts/register-discord-commands.ts
