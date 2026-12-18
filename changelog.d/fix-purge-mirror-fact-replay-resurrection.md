---
important: security
---
**Restore-time fact-purge replay now rebuilds affected page chunks, redacts matching request intents, sweeps secondary stores, and fails closed on incomplete sweeps or rebuilds (#12501).**

### Fixed
- **Fact-purge replay chunk rebuilds and request-journal redaction (#12501)** — Restoring a backup after a fact purge now deletes and rebuilds `content_chunks` for affected inline and segmented (>1 MiB) pages, inserts holding-page tombstones, deletes consolidated takes, sweeps `query_cache`, `persistence_effects`, `derived_generations`, `decide_review_queue`, `decide_review_proposals`, `decide_proposals`, `trust_proposals`, `open_loops`, `write_gate_holds`, `write_gate_receipts`, `take_proposals`, `core_edit_notices`, and version carriers, redacts matching terminal `persistence_requests` intents, and fails closed with `purge_blocked_pending_recovery` when a pending or recovering request still carries the purged claim on both PGLite `backup restore` and Postgres `beliefs replay-purges --apply`.
- **Fail-closed purge replay verification (#12501)** — Post-commit projection rebuilds and segment derivation sweeps now run before `coverage.restored` is stamped `complete`, verify that every affected live inline and segmented page is sealed with zero stale chunks and completed sweeps, and resume interrupted or stalled rebuilds on retry without overwriting `partial` with `none`. Contributed by @DaCal90.
