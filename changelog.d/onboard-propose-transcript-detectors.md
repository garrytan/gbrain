**`gbrain propose` now spots a task you keep starting the same way and context you keep pasting, from your archived agent conversations, with no Google account and no model call.**

### Added
- `repeat_task`: three or more conversations that opened with the same request (its first sentence, at least 4 words, not a question) become one job, estimated at 5 minutes per repeat beyond the first, handled by a skill you could save (`gbrain skillify scaffold`).
- `repasted_context`: the same pasted block of 200 or more characters in two or more conversations becomes one job, estimated at 2 minutes per repeat, handled by saving it once. Accepting it returns the pages to read (`gbrain get`), never a command that writes the paste, and the brief says to keep the saved page in the conversations' own source. Claude Code marks pastes; other agents' sessions have none to find.
- Both sentences say how many conversations were read, and accepting either returns a first-unit brief of page references with a preview action; nothing pasted is saved as your own words.

### Changed
- The three conversation signals (`repeat_question` too) now share one bounded read of the archive and count conversations, not day pages, so a conversation that runs over several days counts once. They read each message the archive labels as yours whole, including its later lines, and skip slash commands and the harness's own bookkeeping.

### Fixed
- `gbrain onboard --propose` no longer reports a held lock as `sync_running` when the lock it was handed is not the source's own sync lock; that case now shows as a failure with its real message.

<!-- behavior-change: propose_transcript_jobs_gst4184 -->
