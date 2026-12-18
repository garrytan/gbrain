---
important: security
---
**Restore-time fact-purge replay now rebuilds affected page chunks, redacts matching request intents, sweeps secondary stores, and fails closed on incomplete sweeps or rebuilds (#12501).**

### Fixed
- **Fact-purge replay chunk rebuilds and request-journal redaction (#12501)** — `replayOne` in `src/core/belief/purge-mirror.ts` now deletes and rebuilds `content_chunks` for affected inline and segmented (>1 MiB) pages, sweeps `query_cache`, `persistence_effects`, `derived_generations`, `decide_review_queue`, `decide_review_proposals`, `decide_proposals`, `trust_proposals`, `open_loops`, `write_gate_holds`, `write_gate_receipts`, `take_proposals`, `core_edit_notices`, and version carriers (`registerVersionCarriers`), and redacts matching committed `persistence_requests` intents while leaving pending requests untouched (`skipPending`) on both PGLite `backup restore` and Postgres `beliefs replay-purges --apply`.
- **Fail-closed purge replay verification (#12501)** — `finishReplayedPurgeRebuilds` surfaces projection rebuild failures and verifies that every affected live inline and segmented page is sealed with zero stale chunks and completed segment derivation sweeps before reporting `purge_replay.state` as `complete` (keeping failed PGLite restores unpublished and recording `partial` on Postgres `coverage.restored` before throwing `purge_replay_incomplete`). Contributed by @DaCal90.
