**Rust engine shadow evidence no longer holds swap readiness failed for a week because a private ranked read's rows only changed order while a relation was dirty.**

### Fixed
- A private ranked read (`searchVector`) whose rows only changed order (`order_diff`) while a relation was dirty was booked `inconclusive` with reason `privacy_check_incomplete`. Its rerun is refused while the relation is dirty, so it closed `skipped:closing` and counted as 1 unexplained difference, which kept readiness criterion 3 failed for 7 days. Such a read is now `stale` with reason `relation_dirty`, like any other read taken while a relation is dirty: it gets no rerun, is not counted as compared or as an unexplained difference, and still leaves the privacy check open, so criterion 6 stays open while it is inside the 7-day window. The row is written to the ledger at once.
- The shadow comparator version moves to 7, so a running shadow starts a new evidence epoch: rows booked under version 6 stop counting at once, and the minimum shadow days and read counts start again.
- A shadow ledger write that fails (a full disk, a bad path) no longer drops the rows it held: they stay in memory, up to 5,000 rows, and the next write tries again.
- A private read whose options also hold a key that looks like an internal codec tag (for example `$date`) is now still marked private, so its open privacy check is not lost.

<!-- behavior-change: shadow_ranked_dirty_order_stale -->
