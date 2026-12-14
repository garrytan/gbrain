**Explicit capitalization edits, retired conversation replay suppression, typed claim bucket matching, and unlinked auto-link metadata carry now preserve memory truth across reopen and replay.**

<!-- behavior-change: correct_case_edits_and_unchanged_receipt_gst6624 -->

### Fixed
- Explicit `correct` and `remember` calls that name a target fact now honor capitalization-only edits such as `8 Mb/s` to `8 MB/s` without changing global case-insensitive duplicate checks, reject replacement into another active exact duplicate regardless of row order, and return `effect.fact` as `"unchanged"` with no `new_fact_id` across initial, reopened, and journal-resumed receipts when the fact text is unchanged.
- Conversation extraction now walks supersession chains and retired claims across pages, undated replays, and multi-hop histories before inserting extracted facts, preventing old claims from resurrecting while still admitting genuinely later evidence, distinct speakers, isolated visibility scopes, and undone supersessions.
- When saving a typed claim, GBrain matches the metric, unit, period, and date bucket for that period before limiting results. A matching claim from another month no longer blocks a correction or replacement. Recall, duplicate-facts repair, and Markdown fence reconciliation also compare the value, so distinct observations survive a rebuild.
- Auto-linking an unlinked fact onto an entity now preserves omitted `valid_from`, typed claim fields, and exact absolute `valid_until` deadlines on the database row and entity markdown fence (returning typed claim fields and `valid_until` in the response receipt) while keeping explicit caller overrides dominant and leaving explicit `replaces` semantics unchanged.
