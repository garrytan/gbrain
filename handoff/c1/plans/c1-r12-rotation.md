# C1 carry r12 rotation notes (2026-12-14 ~08:45 PST)

r12 replaced r11 (session b6066bcb). Brief: 14345. Base the r13 brief on 14345 plus these deltas.

## Heads at rotation (origin)
- vorflux/c1-carry = 21a8e9fe61
  - 6bcd5a4a99 0d3 READ-ACCESS-STORE (privacy surface: needs the owner's same-day access review in the C1 PR)
  - 795f92bcb7 0d4 SIZE-STATES
  - cabf1fdbe4 0d4-fix SORT ORDER (EMBER-c1-112)
  - 6170e831ad 0d5 INCREMENTAL-SYNC (accepted EMBER-c1-113)
  - 21a8e9fe61 0d5b CREATEVERSION-OPTIONS (DONE sent, not yet ruled)
- vorflux/c1-carry-handoff = this commit (PR-body notes through 21a8e9fe61 in c1-pr-body-notes.md)
- vorflux/c1-lw1-red = 318dc7b39f (unchanged)
- Read only: master 1081b910f0; journal a45f72ae46; queue 3410366f79

## Rulings
- Latest: EMBER-c1-113 (0d5 and Gate addendum 3 accepted; 0d5b GO). Next ruling number: EMBER-c1-114.
- EMBER-c1-110 test-first: red on unchanged code, green, revert to red; size by reading code; every C1 parity file carries a Rust tally pin.

## Open decisions (sent after 0d5b DONE)
- 0d6 SWALLOWED-SYNC-REFUSALS: A) UPSTREAM (sync-upstream.ts:73-81, ~10 TS lines: writeSourceUpstreamObservation + getSource) recommended; B) DEDUPE (listIdentityDecisions not in STORE_MEMBERS; whole entity_identities family lacks TS adapters; ~30-60 lines, unverified past the first refusal; cap ~80, stop with a DECISION if more than 3 adapters or rust/); C) hold both as named limits.
- sync-rename-reconcile.serial "#3583 review: a throwing bookmark advance can no longer lose a sentinel > the orphan sweep sits outside the gate: advance() throwing leaves the sentinel untouched" (test/sync-rename-reconcile.serial.test.ts:1529, assert :1561) fails at HEAD and before 0d5: the test patches engine.executeRaw for `UPDATE sources SET last_commit`, but the advance now uses the typed member (engine-sql/sources.ts:442). Ember to map an owner.

## Next (after 0d6 ruling)
0c, 0e, 1e, 3, 3b, 3c (+b: drainProjections, projections.ts:882, up to ~150 lines), [3d readPageEmbeddingBudget only if assigned; do not start], 4c(a), 4b, 5, 6. Also owed: the carry+journal trial run, including a check of readSegmentedEmbedPage. Re-read 14345 for each item's text.

## Standing gate (Gate addendum 3, EMBER-c1-113)
Every gate run includes both Rule409 tests:
- test/part5-rule409-surface-absence.test.ts on PGLite (`env -u DATABASE_URL bun test ...`).
- test/part5-rule409-reachable-guards.test.ts on pg17 and pg16 with DATABASE_URL, GBRAIN_TEST_ALLOW_DATABASE_URL=1, PART5_RULE409_REACHABLE_PRODUCT=1, GBRAIN_TEST_RUST_ARM=1, GBRAIN_TEST_RUST_ADDON_REQUIRED=1, GBRAIN_TEST_RUST_ENGINE_ADDON and GBRAIN_RUST_ENGINE_ADDON set to rust/target/addon/gbrain_engine.linux-x64-glibc.node, `timeout 900 bun test --timeout=60000`.
Last result (21a8e9fe61): surface-absence 2/0; reachable-guards 2/0 on both ports.

## Gates after any parityTest change
`bun test/engine-parity/coverage.ts --write`, `bun run regen:all`, `bun scripts/classify-tests.ts --check`, typecheck, `bun run check:postgres-lanes` (a new testBackends parity file needs a byte-sorted line in test/postgres-unit-arms.txt), check:engine-sql-ratchet, check:engine-raw-sql-ratchet, check:module-size, check:function-size, check:engine-dynamic-import, check:silent-read-catches, `bun test test/engine-parity/coverage.test.ts`, then census and Rule409.

## Every DONE carries
- Rust addon built from f8d85207a6, sha256 76f8fcc278c073a1604038991273877e8cd9d4070a1a1bbf205eb8dac19aae93.
- Bun 1.4.5 (1.4.4 CI pin not run; no API new in 1.4.5).
- Census line: valid_until allow-list = test/eval-contradictions/no-valid-until-write.test.ts; write-request open-state = test/refresh-barrier-state-audit.test.ts; changelog verbs = test/remediation-command-resolution.test.ts; moveSlugBindings = test/schema-error-write-paths.test.ts; write attribution = test/write-attribution-legacy.test.ts. All 5 also fail at f8d85207a6. Census at 21a8e9fe61: 2808 pass / 5 fail.
- Generated files with line counts, and plugin bundle status (`bash scripts/check-plugin-tree.sh`, `bun run check:openclaw-plugin`; at 21a8e9fe61 both OK, 3 files, 667923 bytes).
- The sync-rename-reconcile.serial case above until Ember maps it.

## Machine notes
- Arms: pglite; pg17 port 55432 (data /var/tmp/pg17); pg16 port 55433 (data /var/tmp/pg16); db gbrain_test; rust with GBRAIN_TEST_RUST_ARM=1 and the addon env. Never run two arms at once, or arms during the census.
- Pre-existing guard failures (item 0e): check:page-body-readers (4), check:engine-sql-dynamic (3), check:silent-read-catches (3 stale rows: sweep.ts#runMaintenanceSweep, sync-anchor.ts#ownsSourceSyncAnchor, sync-anchor.ts#sourceCommitAnchorAllowed).
- Known Rust failure in wide sets: sources-add "single-user personal brain" default-search case (journal lane).
- Do not batch a file write with a command that runs that file.
