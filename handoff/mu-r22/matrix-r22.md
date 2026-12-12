# Round 22 evidence matrix (EMBER-mu-r22-1 Gemini round 8 G1-G6 + EMBER-mu-r22-astra-1 Astra A1-A4)

Base 3a7e88edec. Branch vorflux/mu-r22, head e5049bd9a7 (30 commits, 0 merges), pushed fast-forward to vorflux/mu-unitB.
Counts are pass/fail. Red = the test commit's tests on the code before the fix (the fix's parent). Green = at the fix (or
the integrated head). Revert = the fix commit's non-test diff reversed, tests kept. Arms: pglite, pg (Postgres 17),
embedded (in-process Rust addon), served (served client, env route, GBRAIN_TEST_RUST_MU_ARM=env), config (served client,
config route).

Addons used for the Rust arms (all built with `bun run rust:build --test-hooks`, one shared CARGO_TARGET_DIR):
- base: 3a7e88edec.
- G3 commit tree (G1-G5 rust): green for G4, red for A1 and A3, and the A4 subagent runs.
- G4-revert: the G3 commit tree with only the G4 rust diff reversed.
- A3 fix tree (A1 + A3 rust): green for A1/A3 and every head run (no later commit changes rust).
- A1+A3 revert: the A3 fix tree with both the A1 and the A3 rust diffs reversed. One addon reverts both fixes; each
  test covers only its own fix (pages.test.ts only A1, calibration-profiles.test.ts only A3).

## Gemini round 8 (EMBER-mu-r22-1)

| Item | test -> fix | file | red | green | revert | notes |
|---|---|---|---|---|---|---|
| G2 ratchet: deleting or renaming the scanner script | dd3b3106c3 -> 49c8fab53a | test/check-remote-flag-reads.test.ts (4 scratch-repo cases) | 55/4 | 59/0 | 55/4 | scripts/check-remote-flag-reads.ts: a commit or working tree without the script fails; a marker step starts from the running max SCANNER_VERSION (scannerFloorAt). SCANNER_VERSION stays 2. No baseline change. |
| G1 nested transaction through an enclosing handle inside a nested callback | 32b78ebf1b -> b47f898e1b | test/engine-parity/transaction-settings-order.test.ts (1 case) | pglite 10/0, pg 10/0, embedded 9/1, served 9/1, config 9/1 (Rust hung) | 10/0 x5 | pglite/pg 10/0, Rust arms 9/1 | served engine.ts runTransactionOnce and store-members transaction() refuse (throughEnclosingError). Related unchanged from base on 5 arms: rust-nested-callback 3/0, tx-sibling-savepoint-rollback 42/0. |
| G6 core block reads a bound key's own member once | 8af3a950b4 -> 0c794ff2c4 | test/as-preview-pack-core-sources.test.ts | pglite 22/1, pg 22/1 | 23/0, 23/0 | 22/1, 22/1 | op layer, no Rust arm. `[...new Set(members)]` in core-sources.ts. |
| G4 getTimeline after/before with NUL | 5630986496 -> 3d80c7aa7c | test/engine-parity/timeline.test.ts (1 case) | pglite 43/0, pg 43/0, Rust arms 42/1 (base addon) | 43/0 x5 (G3-tree addon), managed 43/0 at head | Rust arms 42/1 (G4-revert addon) | `no_nul("getTimeline", ...)` before parse_date. Other parse_date gaps: see residuals. |
| G5 parse_date refuses past the buffer before it reads the fraction | 1461673881 -> 4d21ed6205 | rust timeline.rs unit test (test-only call counter in clock.rs) | cargo --lib timeline 59/1 | 60/0 | 59/1 | same answers as before (held >= solid + marker). |
| G3 workspace clippy -D warnings | (CI command is the test) -> da3a2150f6 | `cargo clippy --all-targets --locked -- -D warnings` in rust/ | rc=101, 1 error chunks_exact_to_as_chunks (families/transactions.rs:60) | rc=0; hex_key unit tests 2/0 | rc=101 | `as_chunks::<2>()` |

## Astra audit (EMBER-mu-r22-astra-1), verified at the head before any change

| Item | verdict | test -> fix | file | red | green | revert | notes |
|---|---|---|---|---|---|---|---|
| A1 MUST putPage blank body by JS trim (mu-119) | real (data loss: BOM-only, BOM+NBSP replaced 'keep'; U+0085 alone refused) | 63f4744828 -> 6a39c7cef8 | test/engine-parity/pages.test.ts (1 case: bom, bom-only, nbsp mix, nel, overBlank) | pglite 49/0, pg 49/0, Rust arms 48/1 | 49/0 x5, managed 49/0 | Rust arms 48/1 | `blank()` calls `crate::scope::js_trim`. cargo --lib pages 91/0. Other guards listed under residuals; pages.rs has no other. |
| A2a squash onto trunk (mu-106/mu-136) | not real for the real merge paths | regression test 9efe54ec8e (no fix) | test/check-remote-flag-reads.test.ts "a squash onto a trunk that has neither the scanner nor the allowlist passes" | passes with the base script too (56/4, the 4 = G2 cases) | 61/0 at head | n/a | Real squashes (`git commit-tree <head>^{tree} -p <P>`, then the check): of 3a7e88edec and of the final head e5049bd9a7 onto rust-engine/multiuser 52cfac9222 -> ok (519 rows, 758 reads, ceiling 758; ceiling-ops 184); onto origin/master 3b90b5802e -> ok. Onto Astra's 060865e1b3 -> FAIL (marker on line 11 starts from ceiling 749, the ceiling before it was 324); 060865e1b3 is an earlier commit of mu-unitB itself, not a merge target. Residual / DECISION, no change. |
| A2b guard fixtures (mu-137) | real (guard-self-test.sh rc=1: false positive on good) | 2b4b39fb85 -> 8066920309 | test/check-remote-flag-reads.test.ts (fixture case); scripts/guard-self-test.sh | 60/1; self-test rc=1 | 61/0; self-test rc=0 (61 guards, check-remote-flag-reads bad->fail x2, good->pass) | 60/1; self-test rc=1 | Fixtures only: `# ceiling-ops:` on all three; bad-ceiling row is WRITE-TRUST with a reason, so it fails only for the ceiling, bad only for the missing row. |
| A3 SHOULD calibration tie by id text (mu-115) | real (SQL returns id 10^k-1 before 10^k) | 1231921c4d -> 69015632d9 | test/engine-parity/calibration-profiles.test.ts (1 case) | pglite 6/0, pg 6/0, Rust arms 5/1 | 6/0 x5, managed 6/0 | Rust arms 5/1 | getLatest keeps the best match inside the first instant by `id.to_string()`; isCalibrationProfileUnchanged stays numeric (its SQL has no id alias). cargo --lib calibration 7/0. |
| A4 M04 --as negative checks accept unrelated refusals | real in the test file (as-cli.ts:21-25 was already tight since 5dce9010e0) | 53f2c4538f -> 581aaa020d | test/as-preview-helper-clusters.test.ts | pglite 4/1, pg 4/1 | 5/0, 5/0 | 4/1, 4/1 | test made stricter: each check names its accepted codes. No Rust arm. |
| A4 M17 endedWritePending message fallback | real | 5d1fe2b5ea -> b85f44287b | test/rust-arm-harness.test.ts (FALSE PASS 3b) | 47/1 x5 | 48/0 x5 | 47/1 x5 | structured code decides; message read only when no code. No parity file sets rustPendingStop. |
| A4 M11 chronicleStore after a caught refusal | real, embedded only (served already refetches) | 93873fd6a1 -> 185e552212 | test/engine-parity/transaction-failed-setting.test.ts (1 case) | pglite 4/0, pg 4/0, embedded 3/1, served 4/0, config 4/0 | 4/0 x5, managed 4/0 | embedded 3/1 | the 12 store-returning members' stores refuse once the transaction failed (failed-statement.ts). Only chronicleStore has a test. |
| A4 M12 held declaration vs a later nested transaction | real on the 3 Rust arms | b19816ce6f -> 962dd96dd1 | test/engine-parity/transaction-settings-order.test.ts (1 case) | pglite 11/0, pg 11/0, Rust arms 10/1 | 11/0 x5, managed 11/0 | Rust arms 10/1 | one per-clone call stream (clone-calls.ts). |
| A4 M13 rollback failure dropped after refused/lost commit or forced end | real | d88374ff6c -> e6c6ee9cb2 | test/rust-transaction-rollback-failure.test.ts (5 stub cases, 1 retry guard) | pglite 4/4, pg 4/4, Rust arms 5/4 | pglite/pg 8/0, Rust arms 9/0 | same as red | rust_store_unreadable with the commit error as cause; conflict retry still runs after a good rollback. Served sets run at head (see HANDOFF). |
| A4 M18 selfcheck workflow on feature push | no change | - | - | - | - | - | named development-gate exception (docs/ci-event-parity.md:55); residual. |

A4 numbers were taken by the subagents on their own branches from the G3 commit (G3-tree addon), then cherry-picked
with no conflicts; the integrated head reruns are in the table (head addon) and in head-a4.sh's output:
transaction-settings-order 11/0 x5, transaction-failed-setting 4/0 x5, rust-transaction-rollback-failure 9/0 x5
(pglite/pg 9/0 at the head against the subagent's 8/0: one case is `test.skipIf(!HAVE_ADDON)` and finds the built rust/target/addon here), rust-arm-harness 48/0 x5, timeline 43/0 x5, pages 49/0
x5, calibration-profiles 6/0 x5, as-preview-helper-clusters 5/0 x2, check-remote-flag-reads 61/0, coverage 6/0;
GBRAIN_TEST_RUST_MANAGED=1: 11/0, 4/0, 43/0, 49/0, 6/0.

## Other commits
| Commit | What |
|---|---|
| 5789974e84 | Parity lists: coverage.tsv regenerated; rust-tally and rust-managed-tally: transaction-settings-order 9 -> 11, transaction-failed-setting 3 -> 4, timeline 42 -> 43, pages 48 -> 49, calibration-profiles 5 -> 6. coverage.test.ts 6/0 (5/1 before: coverage.tsv was already stale after G1). |
| e5049bd9a7 | Generated artifacts (regen:all): shadow adapter digests (store-members/transactions.ts changed) and structural-suites.tsv (check-remote-flag-reads.test.ts readFileSync suite 42 -> 48). check:regen-all rc=0 after. |

## Pin changes
None loosened. No exact pin was edited. M04 makes the --as checks stricter (allowed by the ruling). Tally and coverage
rows are count increases for new cases only.

## Ratchet
check:remote-flag-reads at the head: ok (519 rows, 758 reads, ceiling 758; ceiling-ops 184), OPEN 0. Same as base. No
rise, no scope-change marker.

## Residuals (listed, not changed)
- G4 parse_date callers with the same NUL gap (they refuse a NUL date late or not as 22021): timeline_queries.rs getOnThisDay
  / getLastSeen (:554 via :618/:645), getTimelineForDate (:567), getSince (:593), upsertEventProjection (:701),
  removeTimelineRows (:736); site_reads.rs deleteTimelineRows (:292); event_rows.rs readEventProjectionId (:168) and
  restoreEventProjection (:224); chronicle_reads.rs readChronicleBackfillBatch (:54); pages.rs listPages
  updatedAfterKeyset / updated_after (:1737/:1743, reachable remotely). Covered: addTimelineEntry, readNewestTimelineEntryId,
  addTimelineEntriesBatch, getTimeline (fixed), insertCanonicalTimelineRows; upsertTakeHorizon by TS validation; not
  reachable: listAbandonedTakes, stageManifestRows (page_body.rs:2377/2382), putPage effective_date (pages.rs:1396).
- A1 other Rust `trim().is_empty()` guards (Rust trim, not JS trim): follower.rs:109, embedding_catalog.rs:96,
  keyword/page_search.rs:71, replica.rs:216, persistence/managed_sync_store.rs:50/671, chunks.rs:276, seed/decode.rs:193,
  repair_scans.rs:183. Not compared against their SQL twins in this round.
- A2a: a squash onto 060865e1b3 fails the marker-start check (DECISION if that path must pass).
- M04: ~40 other asCliCall callers name no refusal codes; field-absent and boolean checks among them could pass on an
  unrelated refusal.
- M11: only chronicleStore has a test among the 12 wrapped members.
- M13 neighbours: rust-engine.ts single-writer commit-error `rollbackTransaction().catch(() => undefined)` (~:1047) and
  `_forceEnd` (~:1079) still drop rollback failures; sync-window ordering of a held call made right after
  tx.transaction() (as before).
- M18: no change (named exception).
- Intermittent pg failure in as-preview-helper-clusters "withPrivacyHoldReplies" (held count 0 once at the G3 commit,
  passed on rerun); not caused by this round.
