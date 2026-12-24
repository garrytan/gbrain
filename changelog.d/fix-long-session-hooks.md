---
important: data-loss
---
**What you said in a long Claude Code or Codex session is now saved whole by the hooks.**

### Fixed
- When a session ended, the hook read only the newest 10 MiB of its file (in Codex also the start). Tool output and screenshots fill most of that file, so what you said earlier was left out, and nothing told you. The hook now reads the whole file at any size, in pieces.
- Before a compaction, the hook read only the newest 2 MiB. One large screenshot was enough to leave out everything you said before it. It now saves everything since the last compaction.
- Resuming a long session no longer replaces its saved text with only the newest part.
- When one compaction wasn't saved, the end of the session no longer saves the whole session a second time. It adds only the missing part and what came after the last compaction, so the rest isn't sent to the model twice.
- When old saved text is cleaned up before anything has read it, the session no longer counts that part as saved. If you go on with the session, it's saved again.
- After the update, a long session that you resume is read once more only where its saved text was cut and less than 8,000 characters in a row are the same.
