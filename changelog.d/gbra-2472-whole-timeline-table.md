---
important: data-loss
---
**GBrain finds and repairs a main table that lost its key, its defaults or its links.**

<!-- behavior-change: table_rules_repaired -->

### Fixed
- A table that was once copied and swapped by hand kept its rows but lost its primary key, its defaults and its links to other tables, and nothing said so. New timeline entries then had no number: an entry taken out of a page stayed stored and could come back into the page's text. Every upgrade now gives the ten main tables back what they lost, one transaction per table, with a count before and after. A table with more than 250,000 rows waits for `gbrain repair table-rules --apply`, because saving waits meanwhile. No row is deleted: what cannot stay goes into `gbrain_repair.set_aside` with the reason. Ordered purges, a removed source and a move to another engine take those rows into account. An entry that got its number from the repair and that the page's text never had stays in the database; no save writes it into the text. By hand: `gbrain repair table-rules`, then `--apply`.
- `gbrain doctor` has a new check, `table_rules`. It names the table, what it lost and what that stops.
- A save that could not find a stored timeline entry it meant to change or remove says so (`timeline_rows_not_changed`), and never writes an entry it cannot match into the page's text.
- `gbrain repair orphan-children` no longer deletes rows from a table that lost its link to pages; `table-rules` keeps them.
- `gbrain repair timeline` without `--apply` takes no row locks, so the preview also works over a read-only connection.

### Changed
- `skills/migrations/v0.12.1.md` no longer offers the workaround that swapped a table by hand, and names the repair instead.

Not covered: unique constraints, check constraints, and links from other tables to these ten.
