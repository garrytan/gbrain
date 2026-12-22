---
bump: patch
important: data-loss
---

**The conversation archive and `gbrain transcripts ingest` no longer drop turns after a gap between passes, when a session is resumed, or while a session is still growing.**

### Fixed

- The conversation archive catches up when maintenance passes are further apart than its run window (a laptop closed over a weekend). Before, once the first backfill was done, the days in between stayed half-written or missing for good while `gbrain doctor` reported the archive up to date. A brain archived by an earlier release catches up once, on its next passes, and `gbrain doctor` says how many older days are still waiting (#12354).
- A Claude Code or Codex session resumed into a new file gets its own page. Both files used to share one page and overwrite each other's text on every `gbrain transcripts ingest` run. `gbrain transcripts status` counts a resumed Codex rollout as imported only once its own page exists (#12714).
- A Gemini CLI session resumed from a legacy `.json` file is read from that file and the `.jsonl` beside it as one session, so the old copy no longer replaces the page with the turns before the resume, and a resume that was cut short loses no turn. Naming either file imports the whole session. When Gemini CLI compresses a session's history, the turns before it stay in the page and the archived day keeps growing (#12640).
- `gbrain transcripts ingest --since last` no longer skips turns written while the previous run was reading, and a session stamped ahead of the clock no longer hides every session until that date. A watermark already ahead of the clock is discarded, and the next run reads everything once (#12641).
- The conversation archive keeps adding to a Grok session's pages as the session grows, over several days too, and archives a repeated reply each time. Grok records no time per message, so the first archived day used to be kept as if the log had been reset. An archived turn now stays on its day, and new turns are dated to the session's latest activity. Turns an earlier release left out come back with `gbrain transcripts archive backfill --from <the day the session was created>` (#12639).

Pages that an earlier release overwrote are rebuilt from the session files you still have by one `gbrain transcripts ingest --all` without `--since`.

<!-- behavior-change: transcript_resume_pages_12714 -->
