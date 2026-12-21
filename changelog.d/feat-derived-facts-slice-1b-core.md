**Durable derived-state fact extraction core runtime that survives queue wipes, worker crashes, and managed authority checks without re-extracting grandfathered pages.**

### Added
- Unified transactional derived-coverage state machine (`src/core/engine-sql/derived-coverage-state.ts` and `src/core/engine-sql/derived-coverage.ts`) enforcing `pages FOR SHARE` to `page_extraction_state FOR UPDATE` lock order, monotonic pipeline versions, revision and attempt fencing, and Cut C dispatch preservation.
- Durable fact-extraction reconciliation (`src/core/facts/durable-coverage.ts`) wired across publication effects, facts backstop, on-demand facts drain and cycle drain, operator retry reset, and `gbrain doctor` health checks.
- Dual-engine PGLite and PostgreSQL 16 suites (`test/derived-facts-coverage-state.test.ts` and `test/derived-facts-queue-loss.test.ts`) covering on-demand queue-loss survival, 100-page upgrade grandfathering with zero provider calls, Cut C per-item batch reconciliation, and state-machine invariants.

### Fixed
- Release write-receipt compaction authority guards for soft-deleted pages and share the exclusion predicate across housekeeping queries.
- Add rolling-upgrade fallback when `watermark_updated_at` is absent during pre-migration watermark writes, and reset process-owned coverage leases on engine graduation.
- Preserve authorized fact extraction across non-body writes when the extractable body hash or body generation matches, unify unmanaged `pending_revision` and managed `authority_revision` lease checks, and settle or park unleased Cut C rows on terminal reconcile skips without starving healthy due pages.
