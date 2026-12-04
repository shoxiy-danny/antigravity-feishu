#!/usr/bin/env bash
# Install and enable antigravity-feishu as a background user service (Linux systemd / macOS launchd).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
SERVICE_NAME="antigravity-feishu"

if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "Error: node not found in PATH. Set NODE_BIN=/path/to/node and retry." >&2
  exit 1
fi

if [[ ! -f "$ROOT/.env" ]]; then
  echo "Error: $ROOT/.env does not exist. Run 'cp .env.example .env' and fill in Feishu credentials first." >&2
  exit 1
fi

mkdir -p "$ROOT/logs"

case "$(uname -s)" in
  Linux)
    UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    UNIT_FILE="$UNIT_DIR/${SERVICE_NAME}.service"
    mkdir -p "$UNIT_DIR"
    sed \
      -e "s|__WORK_DIR__|$ROOT|g" \
      -e "s|__NODE_BIN__|$NODE_BIN|g" \
      "$ROOT/deploy/antigravity-feishu.service.example" > "$UNIT_FILE"
    systemctl --user daemon-reload
    systemctl --user enable --now "${SERVICE_NAME}.service"
    echo "Installed and started systemd user unit: $UNIT_FILE"
    echo "Check status: systemctl --user status ${SERVICE_NAME}"
    echo "Tip (headless VPS): run 'sudo loginctl enable-linger $USER' so the service survives logout/reboot."
    ;;
  Darwin)
    PLIST_DIR="$HOME/Library/LaunchAgents"
    PLIST_FILE="$PLIST_DIR/com.antigravity.feishu.plist"
    mkdir -p "$PLIST_DIR"
    cat > "$PLIST_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.antigravity.feishu</string>
  <key>WorkingDirectory</key>
  <string>${ROOT}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${ROOT}/src/index.js</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${ROOT}/logs/service.log</string>
  <key>StandardErrorPath</key>
  <string>${ROOT}/logs/service.log</string>
</dict>
</plist>
EOF
    launchctl unload "$PLIST_FILE" 2>/dev/null || true
    launchctl load -w "$PLIST_FILE"
    echo "Installed and started LaunchAgent: $PLIST_FILE"
    echo "Check logs: tail -f $ROOT/logs/service.log"
    ;;
  *)
    echo "Unsupported OS: $(uname -s). Start manually with: $NODE_BIN $ROOT/src/index.js" >&2
    exit 1
    ;;
esac
