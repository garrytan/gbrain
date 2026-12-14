# C1 carry r12 rotation notes (2026-12-14 ~09:30 PST)

r12 replaced r11 (session b6066bcb). Brief: 14345. Base the r13 brief on 14345 plus these deltas.

## Heads at rotation (origin)
- vorflux/c1-carry = 10d18f551d
  - 6bcd5a4a99 0d3 READ-ACCESS-STORE (privacy surface: needs the owner's same-day access review in the C1 PR)
  - 795f92bcb7 0d4 SIZE-STATES
  - cabf1fdbe4 0d4-fix SORT ORDER (EMBER-c1-112)
  - 6170e831ad 0d5 INCREMENTAL-SYNC (accepted EMBER-c1-113)
  - 21a8e9fe61 0d5b CREATEVERSION-OPTIONS (accepted EMBER-c1-114)
  - 10d18f551d 0d6a UPSTREAM (DONE sent, not yet ruled)
- vorflux/c1-carry-handoff = this commit (PR-body notes through 10d18f551d in c1-pr-body-notes.md)
- vorflux/c1-lw1-red = 318dc7b39f (unchanged)
- Read only: master 59e9321050 (carry base 1081b910f0); journal c39253433c; queue 3410366f79 (as last recorded, not rechecked)

## Rulings
- Latest: EMBER-c1-114 (0d5b accepted; 0d6a GO; 0d6b to the next session). Next ruling number: EMBER-c1-115.
- EMBER-c1-110 test-first: red on unchanged code, green, revert to red; size by reading code; every C1 parity file carries a Rust tally pin.

## Open order
0d6b, 0c, 0e, 1e, 3, 3b, 3c (+b: drainProjections, projections.ts:882, up to ~150 lines), 3d, 4c(a), 4b, 5, 6. Also owed: the carry+journal trial run, including a check of readSegmentedEmbedPage. Re-read 14345 for each item's text.
- 0d6b DEDUPE (EMBER-c1-114): C1 scope, cap ~80 lines and at most 3 adapters, no rust/. Copy the adapters byte for byte from rust-engine/main src/core/rust-engine/store-members/entity-identities.ts (listIdentityDecisions :89, listEntityKeyRows :79); check autoLinkCompanies' member (company-auto-link.ts:39). Done = the 2 [dedupe] stderr lines are gone and a parity case shows decisions reconciled and companies linked on all arms. Then the dedupe entries leave SYNC_REFUSALS in c1-carry-upstream-observation, -incremental-sync, -version-options, -size-states, -sources-add (pins move).
- 3d READ-PAGE-EMBEDDING-BUDGET is assigned to carry, right after 3c: copy the TS adapter byte for byte from rust-engine/main src/core/rust-engine/store-members/page-embedding-budget.ts (readPageEmbeddingBudget :24, fromExact for spent_usd and reserved_usd). Red first on 4 arms. Change members/content.ts:113 off 'held'. The napi and store members are already on carry (page_embedding_budget.rs). No rust/; a rust/ need is a DECISION.
- Candidate items found in 0d6a (not assigned; DECISION before work): doctor adoptedSkillPackSourceIds onto the existing typed member listAdoptedSkillPackSourceIds (needs 12 doctor stub-engine tests updated); doctor readConnectorLastError has no typed member.

## INIT EXIT-1 note
master 7e027cedc1 (PR 11737) makes `gbrain init --rust` exit 1: the v0.11.0 job-queue smoke fails on Rust (owner_unavailable, then raw_sql missing). Carry does not have that commit. Part 8 fixes it in-part (init-race fix d3fe63bece, PR 11810, which also changes init-rust.ts and rust-init-concurrent.test.ts). Build no separate fix; when part 8 lands, take part 8's init-rust.ts. Do not merge master past 7e027cedc1 into carry until then. A gate that shows init exit 1 has this known cause; name it.

## Standing gate (Gate addendum 3, EMBER-c1-113)
Every gate run includes both Rule409 tests:
- test/part5-rule409-surface-absence.test.ts on PGLite (`env -u DATABASE_URL bun test ...`).
- test/part5-rule409-reachable-guards.test.ts in the real lane on pg17 and pg16 with DATABASE_URL, GBRAIN_TEST_ALLOW_DATABASE_URL=1, PART5_RULE409_REACHABLE_PRODUCT=1, GBRAIN_TEST_RUST_ARM=1, GBRAIN_TEST_RUST_ADDON_REQUIRED=1, GBRAIN_TEST_RUST_ENGINE_ADDON and GBRAIN_RUST_ENGINE_ADDON set to rust/target/addon/gbrain_engine.linux-x64-glibc.node, `timeout 900 bun test --timeout=60000`.
Last result (10d18f551d): surface-absence 2/0; reachable-guards 2/0 on both ports.

## Gates after any parityTest change
`bun test/engine-parity/coverage.ts --write`, `bun run regen:all`, `bun scripts/classify-tests.ts --check`, typecheck (`bun run typecheck`), `bun run check:postgres-lanes` (a new testBackends parity file needs a byte-sorted line in test/postgres-unit-arms.txt), check:engine-sql-ratchet, check:engine-raw-sql-ratchet, check:module-size, check:function-size, check:engine-dynamic-import, check:silent-read-catches, `bun test test/engine-parity/coverage.test.ts`, then census and Rule409.

## Standing rules
- Red first; never loosen a test; no new COLLATE "C" on a live Postgres read.
- Review cap 1 round for a light change, 2 at most. Every review brief asks "What does this port do differently from the TypeScript that no parity case checks?" and asks for a risk assessment.
- Name every limit in the PR-body note.

## Every DONE carries
- Rust addon built from f8d85207a6, sha256 76f8fcc278c073a1604038991273877e8cd9d4070a1a1bbf205eb8dac19aae93.
- Bun 1.4.5 (CI pins 1.4.4, not run; no API new in 1.4.5).
- Census line: valid_until allow-list = test/eval-contradictions/no-valid-until-write.test.ts; write-request open-state = test/refresh-barrier-state-audit.test.ts; changelog verbs = test/remediation-command-resolution.test.ts; moveSlugBindings = test/schema-error-write-paths.test.ts; write attribution = test/write-attribution-legacy.test.ts. All 5 also fail at f8d85207a6. Census at 10d18f551d: 2808 pass / 5 fail.
- Generated files with line counts, always including src/shadow/adapter-digests.generated.ts when it changes (the shadow adapter file digest, not the privacy digest); plugin bundle status (`bash scripts/check-plugin-tree.sh`, `bun run check:openclaw-plugin`; at 10d18f551d both OK, 3 files, 667923 bytes).

## Pre-existing failures (not carry's)
- Guards (item 0e): check:page-body-readers (4), check:engine-sql-dynamic (3), check:silent-read-catches (3 stale rows: sweep.ts#runMaintenanceSweep, sync-anchor.ts#ownsSourceSyncAnchor, sync-anchor.ts#sourceCommitAnchorAllowed).
- sync-rename-reconcile.serial (test/sync-rename-reconcile.serial.test.ts:1529, assert :1561): a MASTER failure. The typed advance move came from master e36cf723f5 (PR #11311), in base 1081b910f0. Do not fix on carry.
- Known Rust failure in wide sets: sources-add "single-user personal brain" default-search case (journal lane; brainServes, access/serves.ts:30).

## Machine notes
- Arms: pglite; pg17 port 55432 (data /var/tmp/pg17); pg16 port 55433 (data /var/tmp/pg16); db gbrain_test; rust with GBRAIN_TEST_RUST_ARM=1 and the addon env. Never run two arms at once, or arms during the census.
- Do not batch a file write with a command that runs that file.
