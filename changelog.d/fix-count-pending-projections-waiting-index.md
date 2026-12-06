**Postgres pending-projection coverage counts now stay on the partial waiting index instead of falling back to sequential or source-wide scans.**

### Fixed
- Ordered bounded pending-projection coverage counts by `(source_id, page_kind, slug)` before `LIMIT`, matching the `idx_pages_projection_waiting` index key just like the projection readiness probe. Without that ordering, Postgres has no column-to-column selectivity for `IS DISTINCT FROM` and fell back to scanning sealed pages or `idx_pages_source_id` on large analyzed tables and after stale `pg_statistic` survived `TRUNCATE`.
