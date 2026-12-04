#!/usr/bin/env bash
# Example wrapper script to route ONLY `agy` through a local SOCKS5/HTTP proxy (e.g. Cloudflare WARP)
# while keeping the Feishu Node bridge connected directly.
#
# Usage:
#   chmod +x examples/agy-proxy.sh
#   Set in .env: AGY_BIN=/absolute/path/to/examples/agy-proxy.sh
#
# CRITICAL: Always keep loopback (127.0.0.1, localhost, ::1) in NO_PROXY / no_proxy,
# otherwise `agy` cannot reach the bridge's loopback outbound Feishu MCP or local MCP servers.

PROXY_URL="${AGY_PROXY_URL:-socks5h://127.0.0.1:25344}"
export ALL_PROXY="$PROXY_URL"
export HTTPS_PROXY="$PROXY_URL"
export HTTP_PROXY="$PROXY_URL"

# Add any private/LAN/self-hosted MCP domains after ::1 (comma-separated)
export NO_PROXY="${AGY_NO_PROXY:-127.0.0.1,localhost,::1}"
export no_proxy="$NO_PROXY"

AGY_REAL_BIN="${AGY_REAL_BIN:-$HOME/.local/bin/agy}"
if [[ ! -x "$AGY_REAL_BIN" ]]; then
  AGY_REAL_BIN="$(command -v agy)"
fi
exec "$AGY_REAL_BIN" "$@"
