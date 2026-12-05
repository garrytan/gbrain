**Fixed nine community-reported bugs across extraction limits, stale sync hold counters, doctor checks, dream pattern evidence counting, Google Calendar dating, and Markdown table wikilinks.**

<!-- behavior-change: patterns_min_evidence_distinct_origins_11068 -->
<!-- behavior-change: google_calendar_local_event_date_11081 -->

### Fixed
- Honored `--limit N` on `gbrain extract --stale` across both link and mention passes, dry-run previews, managed brains, and owner-delegated runs, while rejecting non-positive or non-integer limits (#10993).
- Reconciled stale `sync-hold-summary` counters to zero inside a locked transaction when `gbrain sources retry-held` finds zero remaining hold records for a source incarnation (#11032).
- Checked `$CLAUDE_CONFIG_DIR/.claude.json` in `gbrain doctor` `harness_wiring` for both active MCP registration lookup and bootstrap unreadable-config detection (#11031).
- Reported `warn` with unknown health instead of absent-table `ok` when `gbrain doctor` `secret_store` encounters permission-denied or non-missing-table database read failures (#11056).
- Warned as bounded-unknown in `gbrain doctor` `purge_mirror` when recent purge tombstones exceed the 10,000-request scan cap while keeping exact 10,000-row scans clean (#11055).
- Counted `dream.patterns.min_evidence` over distinct origin transcripts instead of raw reflection pages across owner, external, and cycle-sliced passes (#11068).
- Excluded archived sources from `gbrain doctor` `multi_source_drift` on both local and remote report paths (#11076).
- Added local-day `event_date` frontmatter to rendered Google Calendar event pages so evening events in negative-UTC time zones date to their local day (#11081).
- Stripped trailing escape backslashes from Obsidian table-escaped wikilink aliases (`[[name\|alias]]`) across filesystem link extraction, frontmatter unwrapping, and whitespace-padded generic wikilinks (#11006).
