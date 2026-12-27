**After a compaction the agent is told only about names it was really looking for, an empty search is no longer held up by the database, and a reopened session is read once.**

### Fixed
- After a compaction, the note "not loaded: … names" counted up to eight names from the conversation, although only the first four are ever looked up, and many of the rest are ordinary words. It now counts only the names that are looked up, each once. (#13257)
- A search, query or recall by an agent that finds nothing checks whether a source is closed to that agent. Postgres could spend several seconds compiling that check on a larger brain, for work that takes a millisecond. It no longer compiles it. (#13166)
- A session that was closed, opened again and then compacted was sent to the facts model from its start a second time, and paid for twice. The turns already read when it closed are now skipped. What no model answered, or what was read into another source, is still read. (#13871)

Contributed by @DaCal90
