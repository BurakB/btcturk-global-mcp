#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
APP_DIR=${APP_DIR:-$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)}
TMP_MCPB="/tmp/btcturk-global-test-$$.mcpb"

cleanup() {
  rm -f "$TMP_MCPB"
}
trap cleanup EXIT INT TERM

cd "$APP_DIR"

echo "==> [1/5] Node runtime"
node -v

echo "==> [2/5] Running offline unit & integration test suite"
BTCTURK_DISABLE_KEYCHAIN=true node --test test/*.test.mjs

echo "==> [3/5] Packing .mcpb bundle into /tmp (read-only rootfs safe)"
node ./scripts/pack-mcpb.mjs --out "$TMP_MCPB"
[ -s "$TMP_MCPB" ]

echo "==> [4/5] Verifying CLI entrypoints"
node ./bin/btcturk-global-mcp.mjs --version
node ./bin/install.mjs --target print-config >/dev/null

if [ "${RUN_LIVE_SMOKE:-0}" = "1" ]; then
  echo "==> [5/5] Running live read-only public API & WebSocket smoke test"
  node ./scripts/smoke-live.mjs --ws
else
  echo "==> [5/5] Skipping live smoke test (set RUN_LIVE_SMOKE=1 to enable)"
fi

echo "==> Container test suite passed."
