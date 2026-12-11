#!/bin/bash
# Tower-side deploy for the mastra stack. Installed by hand (not by CI) at
#   /mnt/user/appdata/mastra-app/deploy.sh   (root:root 0700)
# and bound to the GitHub Actions SSH key as a forced command in
# /boot/config/ssh/root/authorized_keys:
#   command="/mnt/user/appdata/mastra-app/deploy.sh",restrict ssh-ed25519 AAAA... github-actions
#
# Whatever the SSH client asks to run, this is all that key can do:
#   1. fetch docker-compose.yml from the protected `main` branch on GitHub
#      (never from the caller, so a compromised workflow cannot inject
#      volumes/privileged settings),
#   2. validate it and check it only references the expected images,
#   3. pull images and bring the stack up (only changed services restart).
# It reads no input and takes no arguments.

set -euo pipefail
exec 2>&1

REPO="mrshappy0/shaplabs-agents"
PROJECT_DIR="/boot/config/plugins/compose.manager/projects/mastra-app"
LOG="/mnt/user/appdata/mastra-app/deploy.log"
ALLOWED_IMAGES='^o0atomos0o/mastra-app:latest$'

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$LOG"; }

exec 9>/var/lock/mastra-deploy.lock
flock -w 300 9 || { log "another deploy is running; giving up"; exit 1; }

log "deploy requested (ssh client: ${SSH_CLIENT%% *})"

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

# Contents API (not raw.githubusercontent.com) so a just-merged commit is
# not served stale from the CDN cache.
curl -fsS --max-time 30 --max-filesize 65536 \
  -H 'Accept: application/vnd.github.raw' \
  "https://api.github.com/repos/${REPO}/contents/docker-compose.yml?ref=main" \
  -o "$tmp"

docker compose -p mastra-app --project-directory "$PROJECT_DIR" -f "$tmp" config --quiet

bad_images="$(docker compose -p mastra-app --project-directory "$PROJECT_DIR" -f "$tmp" config --images \
  | grep -vE "$ALLOWED_IMAGES" || true)"
if [ -n "$bad_images" ]; then
  log "refusing: unexpected image(s): $bad_images"
  exit 1
fi

if [ "${DEPLOY_DRY_RUN:-}" = 1 ]; then
  log "dry run: compose from main is valid; images: $(docker compose -p mastra-app --project-directory "$PROJECT_DIR" -f "$tmp" config --images | tr '\n' ' ')"
  exit 0
fi

install -m 600 -o root -g root "$tmp" "$PROJECT_DIR/docker-compose.yml"
cd "$PROJECT_DIR"
# Whole stack: only services whose image or config changed are recreated.
# --remove-orphans also removes containers of services dropped from the
# compose file (e.g. the old mastra-inngest sidecar).
docker compose pull
docker compose up -d --remove-orphans
docker compose ps
log "deploy finished: $(docker inspect -f '{{.Image}}' mastra)"

# Each deploy leaves the previous mastra-app image behind untagged (~860 MB),
# and they piled up in docker.img until Unraid warned it was 80 % full. Remove
# only untagged mastra-app images; Docker refuses any a container still uses.
# Never fails the deploy.
old="$(docker images o0atomos0o/mastra-app --filter dangling=true -q)"
if [ -n "$old" ]; then
  # shellcheck disable=SC2086
  docker rmi $old >/dev/null 2>&1 || true
  log "removed old mastra-app images: $(echo $old | wc -w) asked, $(docker images o0atomos0o/mastra-app --filter dangling=true -q | wc -l) left"
fi
