#!/usr/bin/env bash
# Runs every real-browser test, each against its own fresh game server, and prints which server
# settings each test ran under.
#
#   bash e2e/run_all.sh            # all tests
#   bash e2e/run_all.sh browser_test late_join_spectator_test   # just these
#
# Needs: npm deps installed in server/ and client/, and Python Playwright. The browser is chosen by
# e2e/browser_launch.py: E2E_BROWSER (a Chrome/Chromium path, or "bundled"), else a system Chrome or
# Chromium, else Playwright's bundled Chromium (`python -m playwright install chromium`).
#
# Every server gets PORT=3001, CLIENT_URL=http://localhost:4173 and SESSION_STORE=memory (so runs don't
# share saved sessions). Apart from that, a test runs either under the production defaults (config.ts),
# or with the overrides listed for it below. The overrides only shorten timers or raise a limit for
# that one test's server; the production defaults are never changed. A fresh server per test also means
# per-client limits (all browsers here share one address) never carry over from one test to the next.
set -uo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
LOGS="${E2E_LOGS:-/tmp/bump-club-e2e}"
mkdir -p "$LOGS"

# test name | server env overrides ("" = production defaults) | why
TESTS=(
  "debug_overlay_test||"
  "browser_test||"
  "render_loop_browser_test||"
  "stage1_overlay_audio_test||"
  "v2_features_test||"
  "arena_preview_loop_test|MAX_ROOM_CREATES_PER_MINUTE=20|opens 7 rooms within a minute from one browser; the production limit is 6"
  "background_reconnect_test|AFK_AFTER_MS=6000|AFK label within the test's time"
  "session_browser_test|AFK_AFTER_MS=6000|AFK label within the test's time"
  "late_join_spectator_test|ROUND_RESULTS_MS=1500|shorter break between rounds"
  "connection_reliability_test|OWN_SERVER|starts its own server on :3002 behind a TCP proxy on :3001 (production defaults)"
)

want=("$@")
selected() { [ ${#want[@]} -eq 0 ] && return 0; for w in "${want[@]}"; do [ "$w" = "$1" ] && return 0; done; return 1; }

SERVER_PID=""; PREVIEW_PID=""
stop_server() { [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null && wait "$SERVER_PID" 2>/dev/null; SERVER_PID=""; }
cleanup() { stop_server; [ -n "$PREVIEW_PID" ] && kill "$PREVIEW_PID" 2>/dev/null && wait "$PREVIEW_PID" 2>/dev/null; }
trap cleanup EXIT

wait_for() { for _ in $(seq 1 60); do curl -sf "$1" >/dev/null && return 0; sleep 0.25; done; return 1; }

BROWSER=$(cd "$REPO/e2e" && python3 -c 'from browser_launch import browser_executable as b; print(b() or "Playwright bundled Chromium")') || exit 1
echo "Browser: $BROWSER"
echo "Building server and client…"
(cd "$REPO/server" && rm -rf dist && npx tsc -p tsconfig.json) || { echo "server build failed"; exit 1; }
(cd "$REPO/client" && VITE_SERVER_URL=http://localhost:3001 ./node_modules/.bin/vite build >"$LOGS/client-build.log" 2>&1) || { echo "client build failed (see $LOGS/client-build.log)"; exit 1; }
if curl -sf http://localhost:3001/health >/dev/null || curl -sf http://localhost:4173 >/dev/null; then
  echo "Ports 3001/4173 are already in use; stop the running server/preview first."; exit 1
fi
# The project's own vite binary, exec'd, so PREVIEW_PID is the preview itself (npx would put it a
# process or two further down, and it would outlive the run).
(cd "$REPO/client" && exec ./node_modules/.bin/vite preview --port 4173 --strictPort >"$LOGS/preview.log" 2>&1) &
PREVIEW_PID=$!
wait_for http://localhost:4173 || { echo "client preview did not start"; exit 1; }

failed=0; summary=()
for entry in "${TESTS[@]}"; do
  IFS='|' read -r name overrides why <<<"$entry"
  selected "$name" || continue
  label="production defaults"
  if [ "$overrides" = "OWN_SERVER" ]; then
    label="own server (production defaults)"
  else
    [ -n "$overrides" ] && label="TEST CONFIG: $overrides"
    # shellcheck disable=SC2086
    (cd "$REPO/server" && exec env PORT=3001 CLIENT_URL=http://localhost:4173 SESSION_STORE=memory $overrides node dist/index.js >"$LOGS/$name.server.log" 2>&1) &
    SERVER_PID=$!
    wait_for http://localhost:3001/health || { echo "server did not start for $name"; failed=1; stop_server; continue; }
  fi
  echo; echo "=== $name — $label"
  SHOTS="${SHOTS:-$LOGS/shots}" python3 "$REPO/e2e/$name.py" >"$LOGS/$name.log" 2>&1
  rc=$?
  result=$(grep -E "[0-9]+ passed, [0-9]+ failed|[0-9]+/[0-9]+ checks passed" "$LOGS/$name.log" | tail -1)
  [ -z "$result" ] && result="no result line (see $LOGS/$name.log)"
  [ $rc -ne 0 ] && failed=1
  printf '%s\n' "$(tail -4 "$LOGS/$name.log" | grep -E "✗|Error|Traceback" || true)"
  summary+=("$( [ $rc -eq 0 ] && echo PASS || echo FAIL )  $name — $result — $label${why:+ ($why)}")
  stop_server
done

echo; echo "Summary"
printf '  %s\n' "${summary[@]}"
exit $failed
