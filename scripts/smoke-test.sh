#!/usr/bin/env bash
# Boot smoke test for the built server (run after `mastra build`).
#
# Unit/integration tests import modules directly and never start the server,
# so config errors that only surface at boot (e.g. Mastra refusing a custom
# route under the reserved /api prefix) slip through. This starts the real
# build with dummy settings, checks the routes we depend on, and fails with
# the server log if anything is off. No network calls leave the runner:
# no Discord token (gateway stays off).
set -euo pipefail

PORT=4111
BASE="http://127.0.0.1:${PORT}"
LOG="$(mktemp)"

export MASTRA_JWT_SECRET=ci-smoke-secret
export DATABASE_URL="file:$(mktemp -d)/smoke.db"
export DISCORD_PENDING_PATH="$(mktemp -d)/pending.json"
export OPENAI_API_KEY=sk-ci-not-real
export DISCORD_PUBLIC_KEY=0000000000000000000000000000000000000000000000000000000000000000
export DISCORD_APP_ID=ci
unset DISCORD_BOT_TOKEN DISCORD_CHANNEL_ID || true

pnpm exec mastra start >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT

fail() { echo "SMOKE FAIL: $*"; echo "----- server log -----"; cat "$LOG"; exit 1; }

for _ in $(seq 1 60); do
  curl -sf "${BASE}/health" >/dev/null && break
  kill -0 "$PID" 2>/dev/null || fail "server exited during startup"
  sleep 1
done
curl -sf "${BASE}/health" >/dev/null || fail "/health not ready after 60s"
echo "ok: /health"

code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

# The old HTTP interactions route is gone: Discord interactions arrive over the
# Gateway. Nothing may answer a Discord-style POST at /discord any more.
c=$(code -X POST "${BASE}/discord" -H 'Content-Type: application/json' -d '{"type":1}')
[ "$c" = 404 ] || fail "POST /discord returned $c, expected 404 (old HTTP interactions route is back?)"
echo "ok: no /discord interactions route (404)"

c=$(code "${BASE}/api/agents")
[ "$c" = 401 ] || fail "/api/agents without token returned $c, expected 401 (JWT auth not enforced?)"
echo "ok: /api/* requires a token (401)"

# The built-in scheduler registered the declared schedules in storage.
TOKEN=$(node -e '
const c = require("node:crypto");
const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const data = b({ alg: "HS256", typ: "JWT" }) + "." + b({ sub: "ci-smoke", iat: now, exp: now + 300 });
process.stdout.write(data + "." + c.createHmac("sha256", process.env.MASTRA_JWT_SECRET).update(data).digest("base64url"));
')
schedules=$(curl -sf -H "Authorization: Bearer ${TOKEN}" "${BASE}/api/schedules") || fail "GET /api/schedules failed"
for id in wf_docker-cron-workflow wf_post-update-watchdog-workflow wf_monitor-agents-workflow; do
  echo "$schedules" | grep -q "\"${id}\"" || fail "schedule ${id} not registered: ${schedules}"
done
echo "ok: Mastra schedules registered (daily check + 2 heartbeats)"

echo "smoke test passed"
