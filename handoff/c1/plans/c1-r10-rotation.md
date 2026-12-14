# C1 carry r10 rotation notes (session cc1eb8d2, 2026-12-14 ~04:00 PST)

Rotated at a clean boundary after more than 5 compactions. Base the r11 brief on r10 (14225) plus these deltas.

## Heads at rotation (origin)
- vorflux/c1-carry = 2f0335a024
  - db4cf352bd 0 STORE-BOUNDARIES (accepted)
  - d2c0d72ffc 0b SOURCES-ADD (accepted EMBER-c1-106)
  - e2ead419d9 4 EMBED-READS (reported, not yet ruled)
  - e542238668 0b follow-up: NUL in a source name refuses 22021 on Rust (review-0b P2)
  - 2f0335a024 4 follow-up: Rust-arm tally pin on the embed --stale parity file (review-4 P2)
- vorflux/c1-carry-handoff = this commit (PR-body notes updated through 2f0335a024)
- vorflux/c1-lw1-red = 318dc7b39f (unchanged)
- Read only: master 632dceffee; journal be9ec9df95; queue 3410366f79

## Next (EMBER-c1-106 order; next ruling number EMBER-c1-107)
1. 0d SYNC-ANCHOR: sync-anchor.ts:33 readSyncAnchor (from sync-applicability.ts:148, perform.ts:144). Journal be9ec9df95 does not touch sync-anchor.ts. GO up to ~300 src lines, no rust/. sync-anchor.ts has more executeRaw calls (:141, :218, :282, :287, :309, :357, :371); port only what the sync of an added folder reaches, name the rest.
2. 0c SOURCES-TEST-REGRESSION (test/sources.test.ts, 4 cases; listSourceRecords is not on the stub). Test-only.
3. 1e SLOT-POOL, 3 MIRROR-FENCE (read-only DECISION), 3b, 4b SEMANTIC-DUP DECISION, 5, 6.

## Open items
- review-0b P2 DST usage window: named limit; fix needs the session zone in rust/ (DECISION).
- review-0b P3 (optional): parity case for attach with no --name / --federated.
- review-4 P3s: named limits in PR-body notes (negative limits, NUL binds, non-embedding column, int4 counts).
- embed --stale on Rust next refusal: page-embedding-lease.ts:87 takePageEmbeddingLease (minion_queue; journal maps it in members/jobs.ts:72, not served). New member needs a DECISION. Before it, content-drift-sweep.ts:106 lock (raw SQL in a transaction) refuses and embed swallows it with a warning.

## Machine notes
- Arms script pattern: run each changed test file on pglite, pg17 (:55432), pg16 (:55433), rust (GBRAIN_TEST_RUST_ARM=1). Serial embed files contaminate each other in one bun run; run them one file per process.
- Pre-existing guard failures at d2c0d72ffc and later: silent-read-catches and page-body-readers (stale sweep.ts rows, new readers in sweep-reads.ts/import-screen.ts), engine-sql-dynamic (sweep-reads.ts:110/112/113).
