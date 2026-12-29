---
important: data-loss
---
**Session files that were read without the text you typed after a slash command are no longer deleted.**

<!-- behavior-change: command_text_kept_13131 -->

### Fixed
- From 0.60.817.0 to 0.60.894.0, gbrain left out what a person typed after a Claude Code slash command (`/note Alice Example moved to Acme Example`) and still marked the session file as read, so the file was deleted once it was more than 30 days old. A session from before December 7, 2026 that gbrain read on or after that day may already be gone. Such a file now stays until that text has been read. gbrain records from now on when it was, and every file without such text is deleted as before. A file with such text saved while `memory.auto_writeback` is off is never read, so it stays until you delete it. Nothing is read again or paid for by itself. ([#13131](https://github.com/garrytan/gbrain/issues/13131))

Contributed by @DaCal90
