# Commands & Interaction Guide

## Bridge Built-in Commands

| Command | Action |
|---|---|
| `/model` | Open a wide, grouped Schema 2.0 model picker with full-width single-column buttons (shows available `/alias`; auto-collapses non-active groups when >12 models). Clicking a model switches immediately, inherits your previous thinking effort (or picks the nearest supported level, preferring lower on ties), and collapses the card. |
| `/effort` | Switch thinking level. Only shows levels actually supported by the active model (computed from `availableModels` to prevent invalid `xhigh` errors). Persists `lastEffort` even when temporarily switching through untiered Orchestrator models. |
| `/<alias> <task>` | **Single-turn override**: temporarily switch to `<alias>` at its top effort for this turn only, then automatically revert to your previous model & effort (unless you manually switched mid-turn). Aliases: `/g4n`, `/g4c`, `/g4h`, `/orch-n`, `/orch-c`, `/orch-a`, `/opus`, `/sonnet`. |
| `/usage` | Query live subscription quotas via `agy usage --json` (Gemini & Claude/GPT pools, 5-hour + weekly linear progress bars with local reset times) plus current context usage and last-turn tokens. |
| `/resume` or `/sessions` | Browse local `agy` session history (8 per page, in-place pagination). Labels originating bot, blocks hijacking sessions held by another bot, and inherits your active model & thinking effort preference onto the loaded session. |
| `/clear` | Close the active session and start fresh while inheriting your current model and effort preference (with nearest-level matching if needed). |
| `/status` | Live tile card showing active bot, session ID, model/effort, tier, context %, concurrency, queue depth, idle timer, and host memory/CPU. |
| `/stop` | Cancel the active turn (`session/cancel`), reject pending approvals/questions, and clear queued messages. |
| `/rename <title>` | Set a readable title for the current session. |
| `/help` | Show command summary. |

## Passthrough Antigravity Commands
Any other `/command` (such as `/compact`, `/plan`, `/goal`, `/grill-me`, `/bye`, `/browser`, or custom skills under `~/.gemini/config/skills/`) is forwarded directly to `agy`. `/compact` automatically displays a before/after context compression summary card.

## Mid-Turn Steering (ACP Native)
While `agy` is mid-turn (thinking or executing tools):
- Sending plain text, a quoted reply, or images/files **steers the live turn directly** without killing in-flight tools.
- The previous progress card freezes in place and a fresh progress card opens beneath your follow-up message.
- Single-turn overrides (`/opus ...`), standalone slash commands (`/compact`), or messages sent while an approval/ask card is waiting automatically queue until the turn settles.

## Outbound MCP Tools (Exposed to `agy`)
Every session automatically receives a loopback Streamable HTTP MCP server (`feishu`, secured by a per-boot random Bearer token and bound per `appId` + `chatId`):

- `send_file({ file_path, voice, text })`: Sends images (≤10 MB) as native image messages, files (≤25 MB) as attachments, or audio with `voice: true` transcoded to `.opus` via `ffmpeg` (with optional transcript text).
- `rename_session({ title })`: Lets the agent name the conversation automatically (e.g., during `/bye`).
- `buzz_user({ text })`: Triggers an in-app Feishu urgent banner + sound (requires `im:message.urgent` scope).
