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

trap 'kill "$web" "$worker" 2>/dev/null' TERM INT

wait -n "$web" "$worker"
code=$?
echo "[start-all] web or worker stopped (exit $code), stopping both" >&2
kill "$web" "$worker" 2>/dev/null
wait
exit "$(( code == 0 ? 1 : code ))"
