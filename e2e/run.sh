#!/usr/bin/env bash
# The plugin end to end in a basic project: a real Payload 3 app (`next dev`, SQLite in a
# file) with the plugin installed from its packed tarball, driven in Chromium by Playwright.
#
#   e2e/run.sh                                                          # on a fake VocalStack
#   VOCALSTACK_API_URL=https://api.vocalstack.com VOCALSTACK_API_KEY=vs_key_… e2e/run.sh
#
# Optional: AUDIO (default e2e/fixtures/hello.mp3), CHROME_PATH, JOB_TIMEOUT_MS.
# See e2e/README.md.
set -euo pipefail
cd "$(dirname "$0")/.."

FAKE_PORT=4610
APP_PORT=4611
PORTS="$APP_PORT"

if [ -n "${VOCALSTACK_API_URL:-}" ]; then
  : "${VOCALSTACK_API_KEY:?Set VOCALSTACK_API_KEY to a vs_key_… key with Read and Write, or leave VOCALSTACK_API_URL out to use the fake}"
  export VOCALSTACK_API_URL="${VOCALSTACK_API_URL%/}"
  FAKE_URL=
else
  PORTS="$FAKE_PORT $APP_PORT"
  export VOCALSTACK_API_URL="http://127.0.0.1:$FAKE_PORT"
  export VOCALSTACK_API_KEY=vs_key_basic_project
  FAKE_URL="$VOCALSTACK_API_URL"
fi
if [ -n "${AUDIO:-}" ]; then
  AUDIO="$(cd "$(dirname "$AUDIO")" && pwd)/$(basename "$AUDIO")"
  export AUDIO
fi

listening() { lsof -ti "tcp:$1" -sTCP:LISTEN 2>/dev/null; }
for p in $PORTS; do
  if listening "$p" >/dev/null; then echo "Port $p is in use; stop whatever runs there first." >&2; exit 1; fi
done

LOGS="$PWD/e2e/.logs"
DATA="$PWD/e2e/.data"
rm -rf "$LOGS" "$DATA"
mkdir -p "$LOGS" "$DATA"
stop() {
  for p in $PORTS; do listening "$p" | xargs kill 2>/dev/null || true; done
  jobs -p | xargs kill 2>/dev/null || true
}
trap stop EXIT INT TERM

# What users install: the package as `pnpm pack` makes it from a fresh build.
pnpm -s build
rm -rf e2e/.pack
mkdir -p e2e/.pack
pnpm -s pack --pack-destination e2e/.pack >/dev/null
mv e2e/.pack/vocalstack-payload-*.tgz e2e/.pack/vocalstack-payload.tgz
(
  cd e2e/app
  # The lockfile pins everything but the tarball, whose checksum changes with each build:
  # pnpm installs the new one and rewrites the lockfile, which is then put back as committed.
  # After changing app/package.json, run `pnpm install` in e2e/app and commit its lockfile.
  cp pnpm-lock.yaml ../.pack/pnpm-lock.yaml
  pnpm install --no-frozen-lockfile --silent
  cp ../.pack/pnpm-lock.yaml pnpm-lock.yaml
  E2E_DATA_DIR="$DATA" ./node_modules/.bin/payload generate:importmap >"$LOGS/importmap.log" 2>&1
)

if [ -n "$FAKE_URL" ]; then
  PORT=$FAKE_PORT node e2e/fake-vocalstack.mjs >"$LOGS/fake.log" 2>&1 &
fi
(
  cd e2e/app
  NEXT_TELEMETRY_DISABLED=1 E2E_DATA_DIR="$DATA" \
    ./node_modules/.bin/next dev --hostname 127.0.0.1 --port "$APP_PORT" >"$LOGS/app.log" 2>&1
) &

wait_for() {
  # Up when it answers 200 (the app compiles its API route on the first request).
  for _ in $(seq 1 180); do [ "$(curl -s -m 120 -o /dev/null -w '%{http_code}' "$1")" = 200 ] && return 0; sleep 1; done
  echo "$2 did not start; see e2e/.logs/" >&2; exit 1
}
[ -z "$FAKE_URL" ] || wait_for "$FAKE_URL/" "The fake VocalStack"
wait_for "http://127.0.0.1:$APP_PORT/api/users/init" "The Payload app"

APP_URL="http://127.0.0.1:$APP_PORT" FAKE_URL="$FAKE_URL" LOGS="$LOGS" node e2e/basic.spec.mjs
