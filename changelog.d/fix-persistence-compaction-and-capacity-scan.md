**Receipt compaction and 7-day capacity snapshots now use indexed scans instead of full-table scans on large persistence journals.**

### Fixed
- Ordered receipt compaction listings (`COMPACTABLE_RECEIPTS_SQL`, `compactWriteReceiptsDetailed`, `housekeepReceipts`, and the native Rust store's `list_compactable_receipts`) by `(completed_at, sequence)` and added partial index `persistence_effects_unfinished` (migration v349) so PostgreSQL uses `persistence_requests_compactable` and an index-only unfinished-effects lookup instead of scanning `persistence_requests_sequence_key` and every row of `persistence_effects`. Also aligned Rust's `list_compactable_receipts` to skip receipts with unfinished effects.
- Replaced the per-principal recursive `CAPACITY_PRINCIPAL_DAYS_SQL` walk with a single indexed scan over `persistence_requests_created` using a literal 7-day interval and `LEFT JOIN LATERAL` effect aggregation, cutting forecast reads to one principal-days query across all principals instead of one per principal.
- Contributed by @snilssonb12 and @Masashi-Ono0611 (Fixes #11043, Fixes #8810, Supersedes #11045).
