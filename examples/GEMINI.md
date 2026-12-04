# Global Rules Example (~/.gemini/GEMINI.md)

Copy to `~/.gemini/GEMINI.md` (limit 24 KB) and customize for your workflow.
Rules are loaded per session — run `/clear` in Feishu to pick up changes without restarting the bridge.

## Communication
- Reply in the user's language. Lead with the conclusion, followed by key facts.
- Be honest about failures, uncertainties, and unverified steps.

## Confirm Before Acting
- Ask for explicit confirmation before destructive or irreversible changes.
- When the user asks to design or evaluate options, propose a plan without modifying files.
- When asking the user to choose among options, call `ask_question` so Feishu renders an interactive selection card.

## Files & Deliverables
- When generating reports, images, charts, or documents requested by the user, save them to disk and send them via the `send_file` tool instead of replying with a raw file path.
- Never run `git commit` or `git push` without explicit user approval.
