**Explicit capitalization edits, retired conversation replay suppression, typed claim bucket matching, and unlinked auto-link metadata carry now preserve memory truth across reopen and replay.**

<!-- behavior-change: correct_case_edits_and_unchanged_receipt_gst6624 -->

### Fixed
- Explicit `correct` and `remember` calls that name a target fact now honor capitalization-only edits such as `8 Mb/s` to `8 MB/s` without changing global case-insensitive duplicate checks, reject replacement into another active exact duplicate regardless of row order, and return `effect.fact` as `"unchanged"` with no `new_fact_id` across initial, reopened, and journal-resumed receipts when the fact text is unchanged.
- Conversation extraction now walks supersession chains and retired claims across pages, undated replays, and multi-hop histories before inserting extracted facts, preventing old claims from resurrecting while still admitting genuinely later evidence, distinct speakers, isolated visibility scopes, and undone supersessions.
- Typed claim duplicate detection now matches the full structured claim slot including the metric, value, unit, period, and period date bucket before limiting results, separating recurring periodic claims across months, preserving distinct periodic observations across recall collapse and duplicate-facts repair, and allowing replacements or unchanged corrections into a target month without false cross-month duplicate refusals.
- Auto-linking an unlinked fact onto an entity now preserves omitted `valid_from`, typed claim fields, and exact absolute `valid_until` deadlines across the database row, response receipt, and entity markdown fence while keeping explicit caller overrides dominant and leaving explicit `replaces` semantics unchanged.
