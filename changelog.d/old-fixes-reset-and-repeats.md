**What you said to OpenClaw right before `/new` or `/reset` is archived, and a preference you repeat stays on the list your agent gets at the start of a session.**
<!-- behavior-change: repeated_fact_stays_on_startup_list -->

### Fixed
- **OpenClaw: messages from before `/new` or `/reset` reach the archive.** Whatever was said after the last archive run and before the reset was never saved, because OpenClaw's history then starts at the reset. GBrain now asks the Gateway for the earlier messages too, for resets of the last days on every run and for all of them with `gbrain transcripts archive backfill --from <day>`. What OpenClaw doesn't return is reported as read only in part. (#13415, reported by @DaCal90)
- **A preference you say again counts from the last time you said it.** GBrain recognized the repeat but kept only the first date, so a preference you had told your agent many times grew old and dropped off the session-start list. The original date stays and is shown next to the new one. Only your own words count: an agent that saves again what it read changes nothing. The date is kept in the database, so repeating yourself makes no Git commit. Recall keeps its order.

Upgrading adds one empty column to the facts table; no row is rewritten.

Contributed by @DaCal90
