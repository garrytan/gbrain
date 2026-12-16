**Stream broad vector index-walk candidates and bound speculative widening so unfiltered and broad source-scoped searches avoid PostgreSQL statement timeouts (GST-7032).**

### Fixed

- Changed `indexWalkSql` in `src/core/search/vector-statement.ts` from `WITH ann AS MATERIALIZED` to streaming `ann AS NOT MATERIALIZED` and `walk_hits AS NOT MATERIALIZED`, stopping as soon as `innerLimit` visible in-scope rows match and probing only the narrow `INDEX_WALK_CHUNK_COLUMNS` on surviving hits instead of running `SELECT *` over every over-fetched row and sorting again (GST-7032).
- Bounded `searchIndexWalk` in `src/core/search/vector-pool.ts` by capping `hnsw.max_scan_tuples` at `POOL_MAX_SCAN_TUPLES` (20,000) via `indexWalkMaxScanTuples` and skipping speculative 4x window widening when the prior attempt already reached `INDEX_WALK_ESCALATION_MAX_ATTEMPT_MS` (500 ms), handing off cleanly to `scopeScanSql` or the pooled vector path without raising timeouts or dropping recall (GST-7032).
