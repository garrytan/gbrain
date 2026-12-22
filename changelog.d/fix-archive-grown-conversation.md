**Finished archive days are checked again when their conversation has grown.**

### Fixed
- `gbrain transcripts archive backfill` checks the finished days of a conversation again when the conversation has new messages, and rewrites a day only when its text changes. Days saved by earlier releases are checked once. These checks come after days that were never archived, and they do not use up those days' share of `transcripts.archive.backfill_days_per_run`.
