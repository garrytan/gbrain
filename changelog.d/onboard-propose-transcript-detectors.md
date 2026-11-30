**`gbrain propose` now spots a task you keep starting the same way and context you keep pasting, from your archived agent conversations, with no Google account and no model call.**

### Added
- `repeat_task`: three or more conversations that opened with the same request (its first sentence, at least 4 words, not a question) become one job, estimated at 5 minutes per repeat beyond the first, handled by a skill you could save (`gbrain skillify scaffold <name>`).
- `repasted_context`: the same pasted block of 200 or more characters in two or more conversations becomes one job, estimated at 2 minutes per repeat, handled by saving it once (`gbrain capture`). Claude Code marks pastes; other agents' sessions have none to find.
- Both sentences say how many conversations were read, and accepting either returns a first-unit brief of page references with a preview action; nothing pasted is saved as your own words.

### Changed
- The three conversation signals (`repeat_question` too) now share one bounded read of the archive and count conversations, not day pages, so a conversation that runs over several days counts once. They read each of your messages whole, including its later lines, and skip slash commands and the harness's own bookkeeping.

### Fixed
- `gbrain onboard --propose` reports `sync_running` for a Google source only when that source's own sync lock is held; any other held lock now shows as a failure with its real message.

<!-- behavior-change: propose_transcript_jobs_gst4184 -->
