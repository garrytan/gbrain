**Made `gbrain history prune` mark pruned version successors in a single linear pass instead of quadratic per-row subqueries.**

### Fixed
- Rewrote `markPrunedHistory` in `src/core/engine-sql/version-prune.ts` to compute pruned-version predecessors with one running-max window CTE over kept and pruned IDs and a single primary-key update, removing the O(N^2) lock-hold stall on pages with thousands of saved versions (#12127) with no schema migration.
- Deduplicated `src/core/page-state/versions.ts` to call the shared `markPrunedHistory` helper so `gbrain history prune`, large-page retention, segmented retention, and holding-page pruning all use the linear implementation.
- Added PGLite and PostgreSQL regression and `EXPLAIN ANALYZE` scan-count tests in `test/history-prune-linear-cte.test.ts` (registered in `test/postgres-unit-arms.txt`) and updated the raw-SQL baseline and write-attribution inventory counts.
