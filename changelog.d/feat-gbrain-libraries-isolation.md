---
bump: patch
---

<!-- behavior-change: library_session_isolation_gblib289767 -->

**Keep reference-library text out of saved conversations and out of OpenClaw prompts after access is lost.**

### Added
- Saved conversations, compaction and session-end capture, dream input, session names and Memorable receipts keep the user's messages and everything before a library excerpt, and replace later assistant replies and tool arguments with a short note, across Claude Code, Codex, OpenClaw, Grok, Gemini CLI, Hermes and Claude.ai and ChatGPT exports. Titles the harness wrote for such a session are left out.
- Every write operation refuses text that quotes an excerpt from an attached or disconnected library (`library_promotion_forbidden`); `remember` with `promote_from_library: true` and provenance is the one way to save it. Facts taken from a page skip quoted and cited archive text.
- `eval.capture` stops keeping questions once a library was attached, and OpenClaw context folding stores no tool result that arrived after a library excerpt.
- The OpenClaw context engine removes excerpts and copies of them, citation ids, library notices, replies based on them and compaction summaries of a revoked or disconnected library before each model call, and restores them if access returns.
- Library searches honour `-word` and `-"a phrase"` exclusions.

### Fixed
- Passwords and tokens are redacted in saved conversations that used a library the same way as in any other conversation.
- Encyclopedia archives compressed in blocks index correctly when a record crosses two gzip members.
- The library search deadline no longer counts the time the search process needs to start, and a default search that times out now says so instead of returning personal results alone.
- `library_session_taint` records a session only when it received an excerpt or reopened a citation.
