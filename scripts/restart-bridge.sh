#!/usr/bin/env bash
# Safe self-restart with optional continue prompt (detaches from service cgroup via systemd-run on Linux).
#
# Usage:
#   bash scripts/restart-bridge.sh ["continue instruction"] ["chatId or appId::chatId"] [--delay=12]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
LOG_DIR="${AGY_LOG_DIR:-$ROOT/logs}"
CONTINUE_FILE="${CONTINUE_FILE:-$LOG_DIR/restart-continue.json}"
DELAY="${RESTART_DELAY_SEC:-12}"

if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "Error: node not found in PATH." >&2
  exit 1
fi

POSITIONAL=()
for arg in "$@"; do
  case "$arg" in
    --delay=*) DELAY="${arg#--delay=}" ;;
    --help|-h) sed -n '2,6p' "$0"; exit 0 ;;
    *) POSITIONAL+=("$arg") ;;
  esac
done

TEXT="${POSITIONAL[0]:-}"
CHAT_ID="${POSITIONAL[1]:-}"

if ! [[ "$DELAY" =~ ^[0-9]+$ ]]; then
  echo "Error: --delay must be a non-negative integer (got: $DELAY)" >&2
  exit 2
fi

# 1. Syntax pre-check before touching the live process
for f in "$ROOT"/src/*.js; do
  if ! "$NODE_BIN" --check "$f" 2>&1; then
    echo "Syntax check failed, aborting restart: $f" >&2
    exit 1
  fi
done

# 2. Atomically write continue prompt (10-min TTL, consumed on read)
if [[ -n "$TEXT" ]]; then
  mkdir -p "$LOG_DIR"
  "$NODE_BIN" -e '
    const fs = require("fs")
    const [, text, chatId, file] = process.argv
    const tmp = `${file}.tmp.${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify({ text, chatId: chatId || "", ts: Date.now() }) + "\n")
    fs.renameSync(tmp, file)
  ' "$TEXT" "$CHAT_ID" "$CONTINUE_FILE"
  echo "Continue prompt saved -> $CONTINUE_FILE (chatId=${CHAT_ID:-auto})"
fi

# 3. Schedule detached restart outside the service cgroup
if command -v systemd-run >/dev/null 2>&1; then
  UNIT="antigravity-feishu-restart-$(date +%s)-$$"
  if [[ "$DELAY" == "0" ]]; then
    systemd-run --user --unit="$UNIT" --description="Restart antigravity-feishu.service" \
      /bin/bash "$ROOT/scripts/do-restart.sh" >/dev/null
    echo "Restart triggered immediately (unit=$UNIT, log=$LOG_DIR/restart.log)"
  else
    systemd-run --user --unit="$UNIT" --on-active="${DELAY}s" --timer-property=AccuracySec=1s \
      --description="Delayed restart antigravity-feishu.service" \
      /bin/bash "$ROOT/scripts/do-restart.sh" >/dev/null
    echo "Restart scheduled in ${DELAY}s (unit=$UNIT, log=$LOG_DIR/restart.log)"
  fi
else
  nohup bash -c "sleep $DELAY && exec /bin/bash '$ROOT/scripts/do-restart.sh'" >/dev/null 2>&1 &
  echo "Background restart scheduled in ${DELAY}s (log=$LOG_DIR/restart.log)"
fi
