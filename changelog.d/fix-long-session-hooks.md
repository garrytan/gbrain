---
important: data-loss
---
**What you said in a long Claude Code or Codex session is now saved whole by the hooks.**

### Fixed
- When a session ended, the hook read only the newest 10 MiB of its file (in Codex also the start). Tool output and screenshots fill most of that file, so what you said earlier was left out, and nothing told you. The hook now reads the whole file at any size, in pieces.
- Before a compaction, the hook read only the newest 2 MiB. One large screenshot was enough to leave out everything you said before it. It now saves everything since the last compaction.
- Resuming a long session no longer replaces its saved text with only the newest part. The session's saved file only grows, and each message is saved once.
- What you said isn't sent to the model a second time when a session is closed, resumed and compacted, or when one of its compactions wasn't saved.
- When old saved text is cleaned up before anything has read it, the session no longer counts that part as saved. If you go on with the session, it's saved again.
- After the update, the missing beginning or middle of a long session is added the next time you resume and close it. Only that part is read.
