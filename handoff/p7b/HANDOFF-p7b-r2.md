# Part 7b handoff r2 (rotation after two context compactions)

TL;DR: All seven 7b areas are merged on origin/vorflux/part7b at 376a6d39952. Current master b1ec662196 is merged. Must-fix 8 is fixed, and every gate is green at that head. READY is blocked only on the new Astra ruling EMBER-astra63-7b-1: must-fix F01-F05, F10 and F13, plus the should-fix fix-or-list split. Two worker branches hold unfinished Astra fixes. Their changes are saved but not verified.

## 1. Heads (all on origin/vorflux/part7b)

| SHA | What |
|---|---|
| 480a06afe2 | 71b, 74-handoff, master 58c3720a4b, store-boundaries move (page_version_reads under trust/), guard fixes, rustfmt |
| 75377e32cb | merge origin/master 28174606db (Part 8 checkpoint) |
| 7fa6f4fab8 | must-fix 8 brands fix |
| 46474d6d97 | must-fix 8 page-body rows |
| 994ae39789 | must-fix 8 test-isolation (withEnv) and newlines fixes |
| a8594f470d | merge group d (vorflux/part7b-74d-r2 ca30c2827f) |
| 2b87d23f235 | merge 7.3/7.5 (vorflux/part7b-7375-r2 0038d863f86) |
| 702f0b4970e | merge origin/master b1ec662196 (clean, no 7b overlap) |
| f1827b488de | store boundaries: the failed-write scans move to persistence/failed_write_scans.rs, and repair_attribution takes pages::proven_revision_actor instead of write_receipt::ActorColumns. No allowance added. |
| 376a6d39952 | shadow adapter digest refresh. **Current head.** |

Part 8 (owner session c52fd9c8) merges 7b only at checkpoints. It was told that 75377e32cb was a checkpoint and that the next one is READY.

## 2. Evidence at the head
- Cheap tier and verify at 376a6d39952: every check 0. Guard tests 72 pass, 0 fail. master-preserved 0. `bun run verify` = 0 (111 pass, 0 fail, 1 self-skip check:moved-skills). check:test-isolation, check:newlines, check:page-body-readers and check:engine-sql-brands all pass.
- Cargo gate at f1827b488de (the source is the same as at 376a): fmt 0, clippy 0, workspace 3592 pass / 0 fail / 24 ignored, gbrain-store 3531 / 0 / 24, boundaries 0.
- Parity with a fresh addon (built 05:09 UTC at f1827), all with the Rust arm run:
  - 71a 14, 71b 35, 72-a 28, 72-b 23, 7375-f 8, 7375-p 11, 7375-r 14, 7375-s 10, 7375-t 9, 74-a1 8, 74-a2 11, 74-b 13, 74-c1 5, 74-c2 5, 74-d 8, 76 6
  - part7-seeded-embedding-withdrawal 7, extract-relationship-sweep 1, first-day-fact-bindings 12 equal + 1 pinned refusal
  - Totals: PGLite 229, Postgres 229, Rust 228 equal + 1 pinned refusal.
- Lanes: every part7b parity file is in test/postgres-unit-arms.txt. The rust-engine.yml and rust-addon-required.yml workflows discover `test/engine-parity/*.test.ts` automatically.
- Line count vs origin/master (scripts/count rules: source = src + rust/crates/*/src without generated files):
  - source +8502 -2048
  - tests/fixtures +15984 -215
  - generated (excluded) +43 -3
  - other (docs, scripts, ci) +281 -374
  - Inherited scaffold (1b801f80efb + a9042194ab2, from before the 7b areas): source +207 -9. This is far below the 14K split threshold.

## 3. Must-fix 8 (done; name these in READY)
- brands fix (check:engine-sql-brands), 7fa6f4fab8: part7b-71a-facade.ts and part7b-74-a2-facade.ts declare the optional members (`preparationRead?`, `_pageTransaction?`) instead of a double cast. This is the same pattern as part6a-postgres-facade.ts:31. Red 2, then ok, then revert-red 2.
- page-body rows (check:page-body-readers), 46474d6d97: 9 rows moved with their statements. 3 new rows:
  - part7b-72.ts hasBodylessPageVersion sql INLINE
  - part7b-74-a2.ts readFactRestorePage field STREAM
  - store-members/part7b-72.ts listInlineVersionTexts field INLINE
  - Red 21, then ok, then revert-red 3.
  - Group d (a8594f470d) adds listRetainedVersionBodies sql+field, readPageInlineBody sql+field and 2 store-members field rows. It removes 2 stale rows: redacted-facts pageTexts and unwithdrawn-facts classifyUnwithdrawnFacts.
  - 7.3/7.5 moves its repair rows with their statements.
- test-isolation fix, 994ae39789: part7-seeded-embedding-withdrawal.test.ts:292 sets GBRAIN_MAX_CHUNK_TOKENS through withEnv.
- newlines fix, 994ae39789: adds a trailing newline to test/fixtures/part7b-71b-closure-master-sql.json.

## 4. OPEN: Astra ruling EMBER-astra63-7b-1
The audit section is in ASTRA63_AUDIT.md on origin/vorflux/astra63-audit (section vorflux/part7b; it audited a8594f470d).
- Every must-fix needs red, green and revert-red logs and a fix SHA in READY.
- A FALSE claim needs file:line evidence.
- Should-fix F06-F09, F11, F12 and F14-F16: fix the cheap ones in scope, and list the rest in READY.
- F02, F04, F10 and F13 share a root with part 8 (P8-G2-1, P8-G3-15, P8-G3-2, P8-G4-3). Fix them here; part 8 takes them at the next checkpoint.

Two workers started on this, and both were cancelled at 05:30 UTC. Their uncommitted work is saved as one unverified commit on each branch:

### vorflux/part7b-astra-a at 808d056e829 (Rust store side: F01, F03, F04, F05, F09)
- F01 (checked_add on the restored row number, a typed overflow error in error.rs and store-errors.ts, and native cases in repair_part7b_74_d.rs plus a part7b-74-d parity case): red, green and revert-red were done on the native test (8/1, then 9/0, then 8/1). The logs were at /var/tmp/p7b/astra/a/f01-*.out on the old machine. Re-run them: the logs are not on the branch. The public parity case was not run.
- F03 (conversation_reads.rs three-valued harness logic, the corrected unit expectation, and part7b-71a parity cases): code edited, not verified. The cargo test was killed mid-build.
- F05 (store-members/part7b-72.ts fractional days): partly edited, not verified. Parity cases are not written yet.
- F04 and F09: not started.

### vorflux/part7b-astra-b at 9145ff45d90 (TS side: F02, F10, F13, plus F06 and F14)
- F02: facts-purge.ts listUnfencedFactRows has master's `ORDER BY source_id COLLATE "C", entity_slug COLLATE "C", id` and the byte-order doc line back. The master-SQL pin test was updated. A two-entity case (people/z vs people/ä) is in part7b-72-b. A red was seen before the fix (72-b 23 pass, 1 fail). Green and revert-red still need to run. Also check whether the doc line is exactly master's text: master's comment wording may differ, so compare with `git show origin/master:src/core/engine-sql/facts-purge.ts`.
- F10: part7b-74-a2.ts checks validity before toISOString, and part7b-74-a2 parity has new cases. Not verified.
- F13: the helpers in 72-a, 72-b and 76 now capture the structured code, and common.ts was changed. The last run at 05:26 UTC shows 3 failures on the new helpers:
  - 72-a "readRowTrustTier refuses a table that is not facts, takes or pages"
  - 76 "take horizons ... bad basis refused"
  - 76 "dream journal reads ..."
  - Find out whether these are real cross-engine error-class differences, which need a fix or an explicit documented assertion, or helper bugs. Never loosen.
- F06 (U+0020-only btrim on source_path, in store-members/part7b-72.ts): a red was seen (72-a 28/1). The fix is partly in; not verified.
- F14: not started.
- Should-fix items that are not started: F07, F08, F11, F12, F15, F16. Each needs a fix-or-list line in READY.

### Merge order for the successor
1. Finish and verify each branch. Then `git merge --no-ff` each into vorflux/part7b.
2. Both branches touch store-members/part7b-72.ts (F05 against F06) and part7b-72-b.test.ts. Resolve by hand and keep both changes.
3. Re-run everything in section 2 at the final head. Also plain-merge origin/master if it moved.

## 5. Agent notes (paste into READY; extend with the Astra fixes)
- DROPPED PLAN ITEM (COORD-p7b-remember-1): the keyless managed remember Rust flip.
  - It needs about 64 persistence-journal / managed-persistence adapters (5.1a/5.1i) plus findActiveSingleFact (6.7) and expireSupersededFact (8.5).
  - Blocking sites: src/core/persistence/journal.ts:249, :257; memory-mutations.ts:250; memory-prepare.ts:63, :112, :157, :221.
  - Owner: managed mode on Rust. The pinned refusal stays a typed refusal from its original point.
- Part-5 members pulled in (7):
  - 5.3: readForecastPredictions, readPredictionLedgerEvents, readLatestTakeGrades.
  - 5.10: readDreamDeferralReceipt, listLaterPersistenceRequests, listCommittedOutputRequests (provenance 497bc19dd2).
  - 5.8: listSourceIncarnations (provenance f8b0dd34ee), merged with 7.3/7.5 and added to PART7B_CARRIED_ALLOWED.
- Master bug kept at parity: Postgres rolls `2026-02-30` over to 2026-03-02, and the 7.6 case asserts master's rollover.
- `_part7bSql` is classified `out-of-scope:internal-helper`.
- Named differences (Rust only unless stated):
  - Byte order on non-C Postgres for listHeldMoveRows, listStruckHeldRows, listUnarchivedSourceRows, listAllUnarchivedSourceIds, listFactsReconcileBacklog, listSegmentedSourcePageSlugs and listSlugHolderSourceIds.
  - Connector kinds are bound as `= ANY($2::text[])`; the rows are identical.
  - Binds are renumbered only in sqlFragment statements.
  - listWriteRequestsByRequestIds: Postgres accepts `{uuid}`, and Rust refuses it.
  - readTrustGeneration answers the Rust commit sequence.
  - lockFactRows makes no store call on Rust.
  - readReindexSpendInputs cannot seed a chunker-lagging page on Rust.
  - 7.3/7.5: recorded_at in listRestoreCoverageEvents is truncated to ms; readPlannerNestLoop answers `?? 'on'`; enable_nestloop is emulated as a planner setting on Rust.
- Served by existing members:
  - listFactsHomeCandidates uses scanUnfencedFactRows, and readSourceCheckoutPath uses readSourceLocalPath.
  - listRetainedVersionBodies: 7.3/7.5's copy was dropped, and group d's copy (identical SQL) is kept.
  - 7.3/7.5's source-wide read was renamed listSegmentedSourcePageSlugs. Group d's pair-based listSegmentedPageSlugs keeps its name.
- Duplicate members with no caller: listHeldFactRows and listFencedFactsOfMissingPages (facts-home uses 72's members).
- Store crate boundaries:
  - page_version_reads moved to trust/.
  - The failed-write scans moved to persistence/failed_write_scans.rs.
  - repair_attribution uses pages::proven_revision_actor.
  - No allowance added.
- 7.3/7.5 conversions:
  - listSourceIncarnations replaces the raw read at generations/repair.ts:230, conversation-labels.ts:222,253, fences.ts:231,354, ontology-facts.ts:108,123, slug-conflicts.ts:406,512,546, unwithdrawn-facts.ts:180 and fact-claim-dates.ts:164.
  - replayWalks (failed-writes.ts:275): SQL engines keep the batched read (8707 test unedited). An engine without raw SQL reads per request.
- Not converted:
  - segmented-mirror.ts:86: shared overlayCanonicalBodies at page-state/snapshot.ts:43.
  - url-clone-fences.ts:105, :125: they need readSourceState, which is held.
  - Same-shape reads outside the list: secret-spans.ts:488, stale-atoms.ts:148, atoms-restore.ts:108, consolidate-ties.ts:71, loop-facts.ts:42, :56 and provenance.ts:42.
- Must-fix 8 fixes: see section 3.
- Cosmetic: a stray blank line at src/core/cycle.ts:1404 was left in place.

## 6. D1 follow-up table (rechecked at 376a6d39952)

| Item | file:line | Touched by 7b | Where it went |
|---|---|---|---|
| people-promotion receipts | test/engine-parity/people-promotion-receipts.test.ts:53 | no (no 7b path routes through Rust deletePages/purgeDeletedPages) | named follow-up |
| sweepStaleRelationships guard | src/core/link-relationships.ts:317, called at src/core/cycle.ts:1497 | yes (71b) | fixed in 7b through typed members; extract-relationship-sweep 1/1 on three arms. Astra F08 notes that its catch swallows a capability refusal: should-fix, open. |
| chronicle store shadow invalidation | no chronicleStore line in the src diff | no | named follow-up |
| clearConversationFacts transaction | src/core/facts/conversation-publication.ts:702 (moved from :662 by master's merge) | no (function text md5-identical to master) | named follow-up |
| waiting-read starvation / late-cancel | src/core/persistence/bounded-reads.ts:107-108, 120-122 | list entries only; wait/cancel logic unchanged | not reached by the B1 regression (PGLite/Postgres only); named follow-up |

## 7. Environment notes (old machine; recreate as needed)
- Bun 1.4.4. Postgres 16 runs on port 55434 with en_US.UTF-8 default collation, which is useful for F02.
- Run DB tests with `DATABASE_URL=... GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_E2E_ALLOW_DB=<db>`.
- Parity with the Rust arm: `GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ENGINE_ADDON=<addon>` after `bun run rust:build`. Confirm a `[rust arm]` summary line in each log.
- Hard rules are unchanged: no force-push, rebase, amend, reset or stash; no PR; never merge to master; no loosened tests; never edit a check script.
