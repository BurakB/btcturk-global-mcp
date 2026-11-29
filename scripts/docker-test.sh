#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)

RUN_LIVE_SMOKE=0
BUILD_RUNTIME=0
IMAGE_TEST="${BTCTURK_TEST_IMAGE:-btcturk-global-mcp:test}"
IMAGE_RUNTIME="${BTCTURK_RUNTIME_IMAGE:-btcturk-global-mcp:latest}"

for arg in "$@"; do
  case "$arg" in
    --live)
      RUN_LIVE_SMOKE=1
      ;;
    --build-runtime)
      BUILD_RUNTIME=1
      ;;
    --help|-h)
      cat <<'EOF'
Usage: sh ./scripts/docker-test.sh [--live] [--build-runtime]

Builds the minimal node:24-alpine test container and automatically runs
the full test suite, .mcpb pack check, and CLI checks inside a read-only
non-root container.

Options:
  --live           Also run live public REST + WebSocket smoke tests (RUN_LIVE_SMOKE=1)
  --build-runtime  Also build the minimal runtime image (btcturk-global-mcp:latest)
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

RUNTIME_BIN=""
if command -v docker >/dev/null 2>&1; then
  RUNTIME_BIN="docker"
elif command -v podman >/dev/null 2>&1; then
  RUNTIME_BIN="podman"
else
  cat >&2 <<'EOF'
Error: No container runtime found (neither 'docker' nor 'podman' is installed on PATH).

On macOS, install one of:
  - Colima + Docker CLI:  brew install colima docker && colima start
  - OrbStack:             brew install --cask orbstack
  - Podman:               brew install podman && podman machine init && podman machine start

Then re-run:
  npm run docker:test
EOF
  exit 127
fi

if ! "$RUNTIME_BIN" info >/dev/null 2>&1; then
  echo "Error: '$RUNTIME_BIN' CLI is installed, but the container daemon/VM is not running." >&2
  exit 1
fi

cd "$REPO_ROOT"

if [ "$BUILD_RUNTIME" = "1" ]; then
  echo "==> Building minimal Alpine runtime image ($IMAGE_RUNTIME)"
  "$RUNTIME_BIN" build --target runtime -t "$IMAGE_RUNTIME" .
fi

echo "==> Building minimal Alpine test image ($IMAGE_TEST)"
"$RUNTIME_BIN" build --target test -t "$IMAGE_TEST" .

echo "==> Running automatic container test suite (read-only rootfs, non-root user)"
"$RUNTIME_BIN" run --rm \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid \
  -e "RUN_LIVE_SMOKE=$RUN_LIVE_SMOKE" \
  "$IMAGE_TEST"
