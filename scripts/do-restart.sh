#!/usr/bin/env bash
# Detached restart worker (invoked by scripts/restart-bridge.sh).
# Ignores SIGPIPE immediately and redirects all output to logs/restart.log.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SERVICE="${AGY_SERVICE_NAME:-antigravity-feishu.service}"
LOG_DIR="${AGY_LOG_DIR:-$ROOT/logs}"
RLOG="$LOG_DIR/restart.log"
DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

trap '' PIPE
mkdir -p "$LOG_DIR" 2>/dev/null || true
exec </dev/null >>"$RLOG" 2>&1

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }

service_pid() {
  systemctl --user show -p MainPID --value "$SERVICE" 2>/dev/null | tr -d '[:space:]'
}

log "=== restart start (worker pid=$$ dry_run=$DRY_RUN service=$SERVICE) ==="

if [[ "$(uname -s)" == "Darwin" ]]; then
  PLIST="$HOME/Library/LaunchAgents/com.antigravity.feishu.plist"
  if [[ "$DRY_RUN" == "1" ]]; then
    log "dry-run OK (macOS LaunchAgent=$PLIST)"
    exit 0
  fi
  launchctl unload "$PLIST" 2>/dev/null || true
  launchctl load -w "$PLIST"
  log "=== macOS LaunchAgent reloaded ==="
  exit 0
fi

if [[ "$DRY_RUN" == "1" ]]; then
  log "dry-run OK (MainPID=$(service_pid))"
  exit 0
fi

old_pid="$(service_pid)"
log "previous MainPID=${old_pid:-0}"

if ! out="$(systemctl --user restart "$SERVICE" 2>&1)"; then
  log "FAILED: systemctl restart returned non-zero: $out"
  exit 1
fi

ok=0
new_pid=""
for _ in $(seq 1 20); do
  state="$(systemctl --user is-active "$SERVICE" 2>/dev/null || true)"
  pid="$(service_pid)"
  if [[ "$state" == "active" && -n "$pid" && "$pid" != "0" && "$pid" != "$old_pid" ]]; then
    new_pid="$pid"
    ok=1
    break
  fi
  sleep 1
done

if [[ "$ok" == "1" ]]; then
  sleep 3
  after_pid="$(service_pid)"
  state="$(systemctl --user is-active "$SERVICE" 2>/dev/null || true)"
  if [[ "$state" != "active" || "$after_pid" != "$new_pid" ]]; then
    log "FAILED: new pid=$new_pid exited within 3s (state=$state pid=$after_pid)"
    ok=0
  fi
fi

if [[ "$ok" != "1" ]]; then
  log "FAILED: could not confirm healthy new process within 20s; check $LOG_DIR/service.log"
  exit 1
fi

log "SUCCESS: new MainPID=$new_pid"
log "=== restart complete ==="
