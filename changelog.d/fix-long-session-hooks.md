---
important: data-loss
---
**What you said in a long Claude Code or Codex session is now saved whole by the hooks.**

### Fixed
- When a session ended, the hook read only the newest 10 MiB of its file (in Codex also the start). Tool output and screenshots fill most of that file, so what you said earlier was left out, and nothing told you. The hook now reads the whole file at any size, in pieces.
- Before a compaction, the hook read only the newest 2 MiB. One large screenshot was enough to leave out everything you said before it. It now reads up to 200 MiB back, and what lies further back is saved when the session ends.
- Resuming a long session no longer replaces its saved text with only the newest part.
- A session whose compactions were all saved is no longer saved and read a second time when it ends just because a compaction was longer than 2 MiB.
- A session of more than 20,000 messages and tool results was sent to your model again on every maintenance run, without end. It's now read once.
- For sessions that ended before the update: resume one and close it, and its whole text is saved. A session that is open during the update can be read once more in part. `gbrain transcripts ingest <file>` saves an old session file without resuming it.

Contributed by @DaCal90.
<!-- behavior-change: long_sessions_saved_whole_13871 -->
