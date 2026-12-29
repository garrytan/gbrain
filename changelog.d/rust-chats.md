**On the opt-in Rust engine `gbrain transcripts archive` saves your agents' chats, a page for each chat and day.**

### Added
- With `"engine": "rust-next"`, `gbrain transcripts archive run` saves the chats of the last days that Claude Code, Codex, OpenClaw, Hermes, Grok and Gemini CLI keep on this machine, without passwords and keys, and `backfill --from <day>` saves older ones. Only you read them, unless you name another source. What you write into such a page stays when the chat goes on, and a page you delete isn't made again. `status` shows what the last run read, and `off` turns it off. It doesn't run by itself on that engine yet.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine answers these commands differently; it refused them before -->
