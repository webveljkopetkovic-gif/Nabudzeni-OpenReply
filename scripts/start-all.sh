#!/usr/bin/env bash
# Runs the web app and the DM worker in one service, for hosts whose free tier
# has no background workers (Render). Migrations run first, as in the Docker
# setup. If either process stops, the other is stopped too and the service
# exits, so the host restarts both instead of keeping a web app that takes
# webhooks while nothing sends. Binaries run directly (no npx) to stay inside
# a 512 MB instance.
set -u

npx prisma migrate deploy || exit 1

# Render gives every service its public URL; use it unless NEXTAUTH_URL is set.
export NEXTAUTH_URL="${NEXTAUTH_URL:-${RENDER_EXTERNAL_URL:-}}"

node node_modules/next/dist/bin/next start &
web=$!
node --import tsx worker/dm-worker.ts &
worker=$!

# On Render there is no scheduler and a free service sleeps after 15 minutes
# without inbound traffic, so run the cron routes from here and call our own
# public URL to stay awake. shortcut: daily jobs run at 05 UTC only if the
# service is up during that hour.
cron_loop() {
  base="http://localhost:${PORT:-3000}"
  secret="${CRON_SECRET:-${NEXTAUTH_SECRET:-}}"
  last_daily=""
  while sleep "${CRON_INTERVAL_SECONDS:-300}"; do
    curl -fsS -m 120 -H "Authorization: Bearer $secret" "$base/api/cron/attach-next-reel" >/dev/null \
      || echo "[cron] attach-next-reel failed" >&2
    curl -sS -m 60 -o /dev/null "$RENDER_EXTERNAL_URL/api/health" || true
    today=$(date -u +%F)
    if [ "$(date -u +%H)" = "05" ] && [ "$last_daily" != "$today" ]; then
      last_daily=$today
      for route in refresh-tokens snapshot-followers cleanup; do
        curl -fsS -m 180 -H "Authorization: Bearer $secret" "$base/api/cron/$route" >/dev/null \
          || echo "[cron] $route failed" >&2
      done
    fi
  done
}
cron=""
if [ -n "${RENDER_EXTERNAL_URL:-}" ]; then
  cron_loop &
  cron=$!
fi

trap 'kill "$web" "$worker" $cron 2>/dev/null' TERM INT

wait -n "$web" "$worker"
code=$?
echo "[start-all] web or worker stopped (exit $code), stopping both" >&2
kill "$web" "$worker" $cron 2>/dev/null
wait "$web" "$worker" 2>/dev/null
exit "$(( code == 0 ? 1 : code ))"
