**`gbrain propose` now spots a task you keep starting the same way and context you keep pasting, from your archived agent conversations, with no Google account and no model call.**

### Added
- `repeat_task`: three or more conversations that opened with the same request (the first sentence of the whole opening message, at least 4 words, not a question) become one job, estimated at 5 minutes per repeat beyond the first. It suggests `gbrain skillify scaffold <name> --description "<what the task does>" --dry-run`, a preview that writes nothing.
- `repasted_context`: the same closed paste of 200 or more characters in two or more conversations becomes one job, estimated at 2 minutes per repeat. Accepting it returns the pages to read (`gbrain get`), never a command that writes the paste, and the brief says a saved page must have readers no broader than every conversation it cites (up to three), or stay a draft. Claude Code marks pastes; other agents' sessions have none to find.
- Both sentences say how many conversations were read, and accepting either returns a first-unit brief of page references with a preview action; nothing pasted is saved as your own words.

### Changed
- The three conversation signals (`repeat_question` too) share one read of the archive that keeps at most 8 MiB of page text and stops in the database, and they count conversations, not day pages: a conversation over several days, or archived into two sources, counts once.
- They read only pages whose speaker marker a trusted importer wrote for you, so a headless or scripted session is nobody's; they find messages with the archive's own anchor, keep a long message the archive split into blocks or pages together, and never read a paste as your words or count a cut-off paste as a repeat.
- A job listed past the five shown is bound to the count it was listed with, so `accept 6 --expect <signal>@<list id>` refuses when that job was turned off or changed, and a listing whose shown jobs are all answered no longer empties the job offered at session start.

### Fixed
- `gbrain onboard --propose` reports `sync_running` for a Google source only when that source's own sync lock is held, and `gbrain sync` reports a lock held inside its work as that lock, not as the source's sync being busy. On a source with no checkout folder, a cycle or sync job that hits such a lock now reports a failure instead of a skip.

<!-- behavior-change: propose_transcript_jobs_gst4184 -->
