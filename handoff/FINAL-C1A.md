# Corrected FINAL READY — neon/carbon fold

TL;DR: READY at 0b97a8795af300e94c4e6927c6662a262009d543. We learned that the earlier READY omitted live checks and fmt. Use the corrected evidence below, not the historical checkpoint.

Exactly one product push after all fixes and completed final gates: 2f71971724 → 0b97a8795a. No PR, CI dispatch, GitHub comment, messages to people, rebase, force push, amend, stash, reset, or moved-part-5 merge.

Post-push no-undo vs origin/master d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8: PASS, 0/34 unapproved differences. Required moved part 5 remains unmerged at 0c8eea5413a6a9a65c5ddb9b00f93d236482a922 under the latest caller-frame ruling.

## Final named suites

| Suite | Passed | Failed | Skipped / ignored / todo |
|---|---:|---:|---|
| Typecheck | exit 0 | 0 | — |
| Verify | 111 | 0 | 1 self-skip |
| cargo fmt --check | exit 0 | 0 | — |
| cargo test -p gbrain-store, all targets | 3393 | 0 | 24 ignored; 268 result rows including empty/doc targets |
| Native lib subset of full run | 1674 | 0 | 5 ignored |
| Native keys_registry | 5 | 0 | 0 |
| Native source_archive | 8 | 0 | 0 |
| Native slug_spellings | 4 | 0 | 0 |
| Owner IPC confirming reads | 10 | 0 | 0 |
| Store boundaries | 281 | 0 | 0 |
| Literal prefix pin | 1 | 0 | 0 |
| Coverage reader | 10 | 0 | 0 |
| Fresh embedding catalog | 1 | 0 | 0 |
| Unstored-field served caller contracts | 4 | 0 | 0 |
| Two refusal tests with final addon | 2 | 0 | 0 |
| Two refusal tests without addon, unrequested | 0 | 0 | 2 skipped |
| Five-file three-engine parity | 29 | 0 | 0 |
| Additional strict receipt relation positive case, three engines | 1 | 0 | 0 |
| Pre-v347/refusal/doctor goldens, PGLite and PostgreSQL | 9 | 0 | 0 |
| Eight census shards | 2742 | 0 | 54 skipped, 47 todo; 2843 tests / 197 files |

Census shard pass/skip counts: 1=240/11, 2=275/16, 3=269/4, 4=210/0, 5=394/0 (47 todo), 6=736/22, 7=359/0, 8=259/1. The prior 2743 pass / 53 skip total is historical. The final unrequested-addon refusal guard explains the changed execution mix; both refusal tests separately passed against the final rebuilt addon.

Final addon build passed from final Rust sources. No Rust edits followed that build. Full Cargo used CARGO_PROFILE_TEST_DEBUG=0 after the disk failure, not --lib-only or a filtered test command.

## Required red / green / revert evidence

- MUST1 safe-chunk privacy fallback: accepted SQL alone reverted, 0 pass / 1 fail; fixed/restored 1 pass / 0 fail on three arms.
- MUST2 fourth indexed spelling-key argument: adapter-only revert 0/1; fixed/restored 1/0 with all three arms.
- MUST3 pre-v347 doctor: baseline and controlled revert fail; the combined revert run is 1 pass / 2 fail (two SQL backends). Fixed PGLite/Postgres exact-output checks pass; final doctor group 9/0. Null-plan separate baseline/revert fail; final group 6/0. Unreadable storage still warns unknown.
- MUST4 restore 0x34: fixed 1/0, revert only known tag 0/1, restored 1/0.
- MUST5 IPC: original 8/1; new fail-first assertion fails; fixed 10/0; revert exits 1; final 10/0.
- MUST6 generated boundaries: controlled old-count doc revert 0/1; regenerated/restored 1/0. Final 685 pairs / 8603 sites / 539 files; no new unallowlisted pairs.
- MUST7 Git-independent prefix pins: old Git test without Git 1/1; literal fixed 1/0; byte mutation red; restored green. Native representative full-key builders remain asserted. Prefix map is not an exhaustive full-builder-encoding claim.
- MUST8 source deletion: fail-first 0/1, fixed 1/0, isolated revert 0/1, restored 1/0. Final source_archive 8/0 and populated SQL/Rust cascade case pass.
- Carbon(a) key registry: fixed 1/0, literal registry revert 0/1, restored 1/0.
- Carbon(b) opt-in refusal guard: old unguarded no-addon red; fixed no-addon 2 skips; reverted guard red; restored 2 skips; required missing addon red; final addon 2/0.
- Carbon(c) receipt relation: initial revert incorrectly stayed green due terminal typed-refusal acceptance. Strict positive equality now captures refusal as data. One-file production revert 0/1, exact restoration 1/0 across three engines.
- Carbon(d) retained false fields: mutation to typed refusal causes 2 expected caller failures; restored served-caller tests 4/0.
- Carbon(e) source cascade fixed; page-purge ownership remains an explicit gap, not claimed complete.
- Carbon(f) ambient/engine guards loosened 0/2, restored 2/0; FAMILIES fallback mutation 0/1, restored 1/0. Final coverage group 10/0.
- Carbon(g) Rust fmt now passes, including effect_scans.rs.

## Final machine status

/code reached 100% (659 MB free) during the first full test build; linker signal 7, no completed test verdict. Removed unused debug output, recovered to 14%, resumed with compact test binaries. At Ember's subsequent cleanup request: /code 20%, root /var/tmp 52%; deleted the unused 87 GB target plus two unused scratch copies; root fell to 22%. Final /code 21%, root 22%. No cargo clean during the needed test. Current checkout and pushed branches remain. PostgreSQL is stopped.

## Final gaps and stop rule

Original five gap rows remain byte-for-byte unchanged. All eight rows have member / owner / reason columns. Added page-purge receipt cleanup owner plus source-ingestion company receipt and query-cache false-field owner gaps. See exact current c1a-gaps.tsv below. readStoredPageHead/readSyncDispatchRow remain multi-read, not atomic snapshot APIs. Existing single-branch parity cases are not newly claimed three-engine coverage.

Stop after READY. 5b-C1b belongs to a new session.

---

# C1a neon/carbon corrections — final verification pending

Ember rulings EMBER-5b-C1a-neon-fold and EMBER-5b-C1a-carbon-addendum supersede the earlier FINAL READY below. Earlier FINAL READY missed three live failures: native gbrain-store lib known-tag assertion, owner-IPC confirming reads, and store-boundary documentation freshness. cargo fmt also failed. The 2743-test enumeration census did not select those suites; it was never full-engine proof. This handoff explicitly corrects that claim.

Selection explanation: scripts/ci-census-tests.sh selects tracked Bun tests by structural-source marker, golden helper, enumerated filename patterns, bounded walker patterns and idle-consumer markers. Neither owner-IPC nor boundary test matched. Cargo is not a Bun test file and the selector never launches Cargo/fmt. These were file-selection omissions, not env gating or a successful skip. The new final gate explicitly adds full cargo test -p gbrain-store (ALL targets), cargo fmt --check, IPC, boundaries and literal-key tests alongside the full serial census. No test weakened to green.

## Requested fixes

1. Frozen hits use requiresSafeChunks(scope), so excludePrivate true inherits safe fence. Populated three-engine red/green/revert proof in final test report.
2. Stored spelling keys fourth argument traverses TS/N-API/native; non-null index keys alter result, not silently dropped.
3. Missing people_promotion_receipts table on pre-v347 SQL brains returns typed null; doctor renders exact legacy healthy pending0 message. Other errors stay unknown. Nullable interface/caller contracts explicit.
4. Restore known-tag list classifies0x34; receipt roundtrip and prefix census tests. No other storage format changes.
5. Six new reads classified local-only owner reads; bumpPageRetrievals remains write with getPage confirmation advice. Added explicit regression.
6. Boundary tool derives685pairs8603sites539files. No new cross-domain pair, no allowlistchange. Old8593doc red, generatorgreen, olddocrevertred, regeneratedgreen.
7. No-Git literal registry pins every one-byte prefix including0x34uniqueness; native full-byte representative builders remain tested. Oldgitdependenttestrednogit, rewritegreen, oldtestrevertred, restoredgreen.
8. Native source andsourceincarnation deletion removes0x34 receipts within existing write transaction and keeps other sources. Three-engine doctor pending2->1. Page deletion andpurge cleanup remains explicit gap; TS purge lifecycle untouched.

## Carbon additions and cheap SHOULDs

- Approved0x34layout row added to RUST_ENGINE_INTERFACES; key bytes4 + receiptID UTF8 (no separator), existing Record JSON payload, ownerreceiptmodule. Claimed4removedfromfree5..9prose.
- Both legacy refusaltests guarded as opt-in; requested Rust with missingaddonfails; unrequested absentaddon skipscleanly; freshaddon mustexecute2tests. Explicit legacy-refusals Rust workflow lane added; no workflow dispatch.
- relationExists receipts truthful; qualifieduppercase presence parity.
- company_receipt andquery_cachefalse retained: changing totypedrefusal changes served getCompanyBrainProfile fallback/profile_incompatible andembeddingPlaneDisagreementCheck healthy->warnunknown. Fourcallercontracts andmutationtwored. Gap names exact fields; docsno longerclaimsstoredreceipt.
- deletePages andpurgeDeletedPages receiptcleanup deferred via exactnamedgap; sourcecascadeimplemented. CurrentRustCLI/MCPpeoplepromote refusesrawSQLbeforecreatingreceipt; contextnotreasonforskip.
- Nonambient andnonengine augmentationnegativecontrols plusFAMILIESfallback mutationproof; restoredstrictreader.
- effect_scans219/222formatted; allRustfmtcheckgreen beforefinalgate.
- plan:null rejects typedonSQL/native; arrays/scalarskeepbaseJSONBbehavior.
- probeTargetRows removesownCOLLATEC tokeepbasePostgreslocale; Rustkeepsbyteorder, namedreorderinventoryentry andnonCfixture.
- listEmbeddingStores hidescatalogbeforeinitSchema; focusedtest.
- STORE_MEMBERS type includes assignedreceiptmembers.
- Single-branch parity cases remain a named limit outside these targeted fullythree-arm cases.
- readStoredPageHead/readSyncDispatchRow still compose multiple native reads, notatomic snapshot APIs; broaderatomicrewrite deferred.
- Cheap lineage checks added acrossaffectedadapters; member-specific semantics beyondknowncanonicalpolicy remain explicitunsupported/refusal boundary, notclaimnewlineageimplementation.

## Final gate and push

Final suitespending. Hold releasedbycarbonaddendum. Make ONE productpush onlyafterallfixesandtests. NoPRCI. Keep movedpart5unmergedperlatestexplicitruling; reportcurrentheadonly. Runno-undoafterpushagainstcurrentmaster. Sourceaccounting refreshafterfinalhead.

# Historical checkpoint — superseded; not final verification

Ember's rulings, not Garry's: EMBER-5b07-accept and EMBER-5b07-caller-frame.
Pushed head: 2f7197172444f840766f8eeb4239c81c1ac8e6d7.
Contains current master: 72d115ef232ad86ee825659ed41d651aaa8a0645.
Plain no-ff master merges only; no rebase, force push, amend, PR or CI dispatch.
Part5 moved to4616932715ce052b8b06dfc8a797ab6e0de599e5; NOT merged, per latest ruling. Last integrated part5 remains2757db49f99e7bc319d099c4373258f296ef3db4.

## Final gates

Typecheck PASS. Verify111pass0fail1selfskip(check:moved-skills no destination),58seconds. Addon release buildPASS.
Full census at final2f71971724:2743pass53skip47todo0fail;2843tests197files. Eight serial shards all exit0, no OOM, no concurrent native build or scratch Postgres.
Receipt/doctor eight serial suite commands at09585b17ba allPASS, including populated three-arm receipt/fence parity, refusal, PGLite/Postgres JSON goldens, PGLite text and registry goldens, required-addon Rust CLI parity. Later72d115 master merge only release metadata/generated notice changes; controlled three-SHA Postgres check at final2f71971724 follows below.
No-undo after push vs current master72d115ef23:PASS0/33. Original five gap lines byte-identical to94dcc3ef4b. Both doctor blobs retain9f53f4c24b/9e7382d2e4.

## Source accounting after part5, against current master

Read-only merge-tree baseline joins integrated part5(2757db49f99e7bc319d099c4373258f296ef3db4) with current master(72d115ef232ad86ee825659ed41d651aaa8a0645). Clean resulting tree ec400ff5966478adc8237c4db8f4e7d32d0b994a.
Source proxy: src/rust/scripts; exclude /tests/, /test/, /fixtures/, test_support, generated, schema-embedded paths. Includes inline native tests conservatively.
Own C1a, baseline -> final head: +3194/-1240.
Inherited part5, current master -> baseline: +15865/-887.
This same-master baseline excludes current-master storage additions from own lines. It replaces earlier raw-base counts rather than attributing dependencies to C1a.
Receipt conservative upper bound before master merge+566/-52, below1500. Final own cap measured after dependencies land.

## Controlled caller-frame check

Actual audit directory: /var/tmp/c1a-caller-state-2nvy62/audit; empty immediately before each invocation. Post-run audit file: /var/tmp/c1a-caller-state-2nvy62/audit/db-disconnect-2026-W50.jsonl. No command between audit reset and doctor. One initialized scratch Postgres DB/config held constant. Scratch Postgres stopped; temporary worktrees removed.
Master72d115ef23, accepted54140e7288, merged2f71971724 emitted317checks in identical order. batch_retry_health exactly equal: ok, No exhausted batch retries in last 24h. Earlier caller-frame difference came from uncontrolled runtime audit history. No doctor/audit code change and no new normalizer.
IMPORTANT: full JSON byte equality NOT met. Raw output hashes differ. Correction to initial test summary: differences include clock/process/version/deadline metadata, not only elapsed_ms. This is not a claim that every doctor JSON byte is identical.
- master SHA256:05444bb2e61d25277c80a4737f555e5fd74bafbb76e685f070dbd56f83012743
- accepted SHA256:f263cd69a775480ff7508636281499bd6422a970ff62ab5b0632844b9d055601
- merged SHA256:853a4b7d84ff5c44661daf082e20aac2a158b0484c744513cf0185b4f46e6be3
Raw differences: master/accepted247paths; master/merged219paths; accepted/merged185paths. Non-timing fields include this_version/writer_version, as_of, application_name/pid, scan fresh_at/checked_at and per-run timeout_ms remainder9999/9999/10000. No merged-specific semantic caller-frame finding remains. Raw inventory retained with test evidence.

## Owner follow-ups

fold the people-promotion receipt members back into the doctor member map and interface when that part lands; remove src/core/rust-engine/register-people-promotion-receipts.ts

census reader: augmentation support can be removed when the receipt members fold back into the doctor map

Historical storage statement: new receipt key family, prefix 0x34 (ASCII 4); existing layouts unchanged. The neon fold now implements native source deletion cleanup. TS page-purge lifecycle remains untouched.

## Exact six gaps

# Named C1a gaps. Columns: member, owner, reason.
probeLiveConsumerRows	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an invented empty registry.
renewConsumerRow	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an unrecorded renewal.
deleteConsumerRow	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an unrecorded deletion.
countEmbeddingHeldPages	embedding-held pages: later 5b slice, not C1a	Rust has no page_embedding_budget storage; refuse rather than report an invented empty held-page count.
listEffectRecoveries	effect recovery worktree: later 5b slice, not C1a	Rust has no recovery-worktree records; refuse rather than report an invented empty recovery scan.
people-promotion receipts: purge and source-deletion cleanup not wired; lands with the part that owns the purge lifecycle (part 7 purge cut or parts 8/9 purge-path members)


Four-way placement evidence remains historical in RECEIPT-PLACEMENT.md. Only the corrected final section can establish readiness. Stop after corrected READY; 5b-C1b belongs to a new session.

## Current final-gate corrections and machine cleanup

At c1579d20fc, typecheck passes after fixing a test-only string parameter to use the BrainEngine store union. The first typecheck failure is retained in neon-final-typecheck-first-failure.log. Verify: 111 passed, 0 failed, 1 self-skip; 57 seconds. Rust fmt passed.

The first full Cargo build exhausted /code at 100% (659 MB free) and the linker stopped with signal 7 before tests ran. No test failure was hidden. Removed only the disposable rust/target/debug output (80 GB) and resumed all Cargo targets with CARGO_PROFILE_TEST_DEBUG=0. Final release addon remains intact. No cargo clean ran during the resumed test.

EMBER-5b-C1a-disk: at the cleanup check /code was 20%, root /var/tmp was 52%. Removed obsolete /var/tmp/cargo-5b-c1a (87 GB), unused /var/tmp/c1a-trial and /var/tmp/c1a-handoff. Kept current product checkout, pushed branches and active handoff worktree. Root fell 52% to 22%; /code remained 20%. Final disk reading follows when checks finish.

Carbon relation test correction: the first revert stayed green because parity accepts terminal typed refusals. A dedicated positive test now catches refusal as data and requires present:true. The exact one-file baseline revert failed 0 pass/1 fail; exact restoration passed all three engines, 1 pass/0 fail. No production harness weakening.

## Source accounting after the neon/carbon fold

Scope proxy: src, rust, scripts; exclude /tests/, /test/, /fixtures/, test_support, generated, schema-embedded. Native inline tests remain conservatively included.

- Against the integrated-master-plus-part-5 baseline tree ec400ff5966478adc8237c4db8f4e7d32d0b994a: own +3356/-1266, 180 files.
- Inherited part-5 source against current master d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8: +15865/-887, 328 files.
- Constructed clean current-master-plus-integrated-part-5 merge tree 57df6772ae1687792bef4ac62993b58e74b10f69. Raw diff from this tree to product is +3471/-4477, 197 files. Do not call all those removals own edits: current master has +3211/-115 in 17 files not present in the product's integrated master basis. The prescribed no-undo audit is separately decisive.
- Receipt-related file conservative changed-line proxy: +546/-6. This counts full receipt modules and changed archive/restore/key registry lines, including inline test content, not every broad source file as receipt implementation. Below the ~1500 guide.

No moved-part-5 merge. Latest caller-frame ruling preserves the accepted caller snapshot. Full doctor raw JSON is not byte-identical across caller states; existing difference inventory remains authoritative. No new normalizer.

## Required owner follow-ups

fold the people-promotion receipt members back into the doctor member map and interface when that part lands; remove src/core/rust-engine/register-people-promotion-receipts.ts

census reader: augmentation support can be removed when the receipt members fold back into the doctor map

Storage: new receipt key family, prefix 0x34 (ASCII 4); existing layouts unchanged. Approved registry row now reserves 4; free digit tags are 5 through 9. Native source deletion/source incarnation cleanup is atomic. deletePages and purgeDeletedPages receipt cleanup remains the explicit part-7/parts-8/9 purge-lifecycle gap. TS purge lifecycle files stay untouched.

## Exact final gaps

```text
# Named C1a gaps. Columns: member, owner, reason.
probeLiveConsumerRows	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an invented empty registry.
renewConsumerRow	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an unrecorded renewal.
deleteConsumerRow	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an unrecorded deletion.
countEmbeddingHeldPages	embedding-held pages: later 5b slice, not C1a	Rust has no page_embedding_budget storage; refuse rather than report an invented empty held-page count.
listEffectRecoveries	effect recovery worktree: later 5b slice, not C1a	Rust has no recovery-worktree records; refuse rather than report an invented empty recovery scan.
people-promotion receipts	part 7 purge cut or parts 8/9 purge-path members	deletePages and purgeDeletedPages receipt cleanup not wired; lands with the part that owns the purge lifecycle.
readSyncDispatchRow.company_receipt	source-ingestion receipt owner	source_ingestion_receipts is not stored; false is retained for served sync/company-profile callers.
hasStoredVectors(query_cache)	query-cache storage owner	query_cache is not stored; false is retained for served embedding init and doctor callers.
```
