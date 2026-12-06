# Environment Variables Reference

The bridge reads `.env` in the project root first, falling back to process environment variables (`.env` always wins to prevent accidental credential leaks from parent shells).

| Variable | Default | Description |
|---|---|---|
| `FEISHU_APP_ID` | *(required)* | Primary Feishu / Lark app ID (`cli_...`). |
| `FEISHU_APP_SECRET` | *(required)* | Primary app secret. |
| `FEISHU_BOT_NAME` | auto-fetched | Custom display name for the primary bot. |
| `FEISHU_DOMAIN` | *(empty = Feishu CN)* | Set `lark` for international Lark (`open.larksuite.com`). |
| `FEISHU_APP_ID_2` … `_N` | *(optional)* | Additional bots sharing the same bridge & `agy` process (pair with `FEISHU_APP_SECRET_N`, optional `FEISHU_BOT_NAME_N` / `FEISHU_DOMAIN_N`). |
| `AGY_BIN` | `~/.local/bin/agy` or `agy` | Path to the `agy` binary. |
| `AGY_CWD` | `$HOME` | Default working directory passed to `session/new` and `session/list`. |
| `ENABLE_MCP` | `1` | Set `0` to disable extra session-injected MCP servers (built-in outbound `feishu` MCP stays active). Tip: global `~/.gemini/config/mcp_config.json` servers use `agy` native lazy-loading, whereas session-injected servers load eagerly. |
| `MCP_SERVERS_JSON` | *(empty)* | JSON array of extra ACP `mcpServers` injected per session. |
| `MCP_SERVERS_FILE` | *(empty)* | Path to a JSON file containing extra ACP `mcpServers` (see `examples/mcp-servers.example.json`). |
| `TRANSCRIBE_MCP_URL` | *(empty)* | Optional Streamable HTTP MCP endpoint for inbound voice transcription. Non-loopback URLs automatically upload audio via `POST <base>/files` first. |
| `TRANSCRIBE_MCP_TOKEN` | *(empty)* | Optional Bearer token for `TRANSCRIBE_MCP_URL`. |
| `TRANSCRIBE_MCP_TOOL` | `transcribe_audio` | Tool name invoked on the transcription MCP server. |
| `MAX_SESSIONS` | `max(3, botCount)` | Concurrent active turns limit; overflow turns queue cleanly instead of failing. |
| `IDLE_MS` | `1800000` (30m) | Close idle `agy` sessions in memory after this duration (history mapping persists and reloads via `session/load`). |
| `PROGRESS_DEBOUNCE_MS` | `300` | Debounce interval (ms) for in-place progress card updates (rate-limit `230429` backs off automatically). |
| `BURST_WAIT_MS` | `1500` | Aggregation window (ms) for rapid multi-image / multi-attachment bursts. |
| `APPROVAL_TIMEOUT_MS` | `600000` (10m) | Auto-reject pending high-risk approval cards after this timeout. |
| `ASK_TIMEOUT_MS` | `600000` (10m) | Auto-cancel pending `ask_question` cards after this timeout. |
| `CARD_TTL_MS` | `600000` (10m) | Expire unclicked `/model`, `/effort`, `/resume` picker cards. |
| `WAIT_BUZZ_MS` | `120000` (2m) | Send an in-app buzz reminder if an approval or ask card waits unanswered (`0` disables). |
| `LONG_BUZZ_MS` | `300000` (5m) | Send an in-app buzz reminder when a user turn finishes after ≥5 minutes (`0` disables). |
| `STATE_FILE` | `./logs/sessions.json` | Session-to-chat persistence file. |
| `CONTINUE_FILE` | `./logs/restart-continue.json` | Optional one-shot continue prompt consumed after self-restart. |
| `LOG_DIR` | `./logs` | Daily bridge log directory. |
| `INBOX_DIR` | `./logs/inbox` | Inbound downloaded attachments directory (isolated per chat). |
