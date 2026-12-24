---
bump: patch
important: data-loss
---

**The conversation archive and `gbrain transcripts ingest` no longer drop turns after a gap between passes, when a session is resumed, or while a session is still growing.**

### Fixed

- The conversation archive catches up when maintenance passes are further apart than its run window (a laptop closed over a weekend). Before, once the first backfill was done, the days in between stayed half-written or missing for good while `gbrain doctor` reported the archive up to date. A brain archived by an earlier release catches up once, on its next passes, and `gbrain doctor` says how many older days are still waiting (#12354).
- A Claude Code or Codex session resumed into a new file gets its own page. Both files used to share one page and overwrite each other's text on every `gbrain transcripts ingest` run. `gbrain transcripts status` counts a resumed Codex rollout as imported only once its own page exists (#12714).
- A Gemini CLI session resumed from a legacy `.json` file is read from that file and the `.jsonl` beside it as one session, so the old copy no longer replaces the page with the turns before the resume, and a resume that was cut short loses no turn. Naming either file imports the whole session (#12640).
- `gbrain transcripts ingest --since last` no longer skips turns written while the previous run was reading, and a session stamped ahead of the clock no longer hides every session until that date. A watermark already ahead of the clock is discarded, and the next run reads everything once (#12641).
- The conversation archive keeps adding to a Grok session's pages as the session grows, over several days too, and archives a repeated reply each time. Grok records no time per message, so the first archived day used to be kept as if the log had been reset. An archived turn now stays on its day, and new turns are dated to the session's latest activity. A session whose earlier turns were never archived is completed by the next maintenance passes, on the day it was created (#12639).
- A note you wrote under the last reply of a Grok chat stays your note when the chat goes on, also on a page that an older version of gbrain saved. The reply above it isn't repeated, and the note isn't saved as the assistant's words (#13821).

A page that an earlier release overwrote is rebuilt when you run `gbrain transcripts ingest <file>` on that session's files, if you still have them. Don't run `ingest --all` for this.

<!-- behavior-change: transcript_resume_pages_12714 -->
