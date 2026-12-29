**On the opt-in Rust engine, Claude Code and Codex get what your brain knows without asking.**

### Added
- With `"engine": "rust-next"`, `gbrain hook` works while `gbrain serve` runs: a session starts with the newest facts and what is new since you left it, and a prompt brings the pages it names. Your private notes come only into your own sessions, and a chat in which one was shown is saved as a private page. The hooks save no copy of the chat there, because `gbrain transcripts archive` reads it from the session's log.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine answers its hooks differently; they found nothing there before -->
