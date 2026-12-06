**Postgres pending-projection coverage counts now stay on the partial waiting index and keep incomplete-results warnings when a capped sample cannot rule out pending pages.**

### Fixed
- Ordered bounded pending-projection coverage counts by `(source_id, page_kind, slug)` before `LIMIT`, matching the `idx_pages_projection_waiting` index key just like the projection readiness probe. Without that ordering, Postgres has no column-to-column selectivity for `IS DISTINCT FROM` and fell back to scanning sealed pages or `idx_pages_source_id` on large analyzed tables and after stale `pg_statistic` survived `TRUNCATE`.
- Treated a capped zero pending-projection sample as unknown unless an uncapped exact-top-hit check already ruled out impact, so 1,000 pending image pages ahead of pending Markdown pages no longer suppress `projection_pending` degraded stamps, notices, or CLI warnings on empty text searches.
