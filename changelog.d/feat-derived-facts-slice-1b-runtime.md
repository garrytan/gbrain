**Durable derived-state fact extraction runtime that survives queue wipes, worker crashes, and managed authority checks without re-extracting grandfathered pages.**

### Added
- Unified transactional derived-coverage state machine (`src/core/engine-sql/derived-coverage-state.ts` and `src/core/engine-sql/derived-coverage.ts`) enforcing `pages FOR SHARE` to `page_extraction_state FOR UPDATE` lock order, monotonic pipeline versions, revision and attempt fencing, and Cut C dispatch preservation.
- Durable fact-extraction reconciliation (`src/core/facts/durable-coverage.ts`) wired across publication effects, persistence consumer maintenance, facts backstop, facts drain, cycle phase, minion worker, retry reset, and `gbrain doctor` health checks.
- Dual-engine PGLite and PostgreSQL 16 suites (`test/derived-facts-coverage-state.test.ts` and `test/derived-facts-queue-loss.test.ts`) covering queue-loss survival, 100-page upgrade grandfathering with zero provider calls, Cut C per-item batch reconciliation, and state-machine invariants.

### Fixed
- Release write-receipt compaction authority guards for soft-deleted pages and share the exclusion predicate across housekeeping queries.
- Add rolling-upgrade fallback when `watermark_updated_at` is absent during pre-migration watermark writes, and reset process-owned coverage leases on engine graduation.
- Preserve authorized fact extraction across non-body managed writes when the extractable body hash and authority revision match the pending coverage record.
