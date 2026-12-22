**Finished archive days are checked again when their conversation has grown.**

### Fixed
- `gbrain transcripts archive run` and `backfill` check the finished days of a conversation again when the conversation has new messages, and rewrite a day only when its text changes. A day whose text stays the same gets no write and no paid call. These checks come after the days that were never archived and have the same limit per run, `transcripts.archive.backfill_days_per_run`.
- After the upgrade, automatic maintenance runs the backfill once more, so days saved by earlier releases are checked too. It stops at its usual limits and goes on in the next pass.
- A day keeps its saved page when the chat tool dropped or edited a message elsewhere in the conversation and the day would read differently without it. `run` reports such a day as `kept`.
