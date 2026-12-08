# Part 6 rotation handoff — 2026-12-08 12:07 PST

BLOCKED, not READY. Ember ordered rotation at 522.5M input+cached tokens / 501:1.
No PR, CI dispatch or Minder. Do not treat the WIP stack as the final scoped PR cuts.

## Rulings in force
- EMBER-part6-rotate: finish no-undo push, preserve every local commit, push same-head backup, then stop.
- EMBER-part6-undo-and-members: restore every master deletion; no allowlist; master-preserved must PASS BEFORE every WIP push. The b44 deletion was a real mistake.
- EMBER-parts89-stack / EMBER-part7-stack-on-6: normal WIP pushes only; parts 7/8/9 plain-merge. Early final-slice pushes follow own typecheck/parity; no force push.
- EMBER-part6-timeline-own: part6/base owns timeline UTC regression; restore master session-zone output. Part5 does not fix it.
- EMBER-part5-visscale-A correction: preserve master visibility test hooks; fix inherited caller conversion, not tests.
- EMBER-part6-timeline-A remaining: concept 10 isolated + 3 full-suite runs on cut and pinned master; near-ceiling solo with requested cargo settings/OOM evidence.
- EMBER-part6-archive-defer: whole new token-member-cli-parity.serial.test.ts leaves to8.4; archive.ts privacy code stays master-identical.
- EMBER-part6-collate-file-to-7.5: whole new collate-repair-scans.test.ts leaves7.5; no repair aliases/duplicate-facts/facts-rehome/consolidate-ties caller changes.
- EMBER-p16.4-witness-at-cut: eight AP2 ledger rows require actual cut tree tsc, own parity PGLite/Postgres/Rust, master-preservation; historical inputs remain unproven. Strict c63/132 d72/172 unchanged.
- EMBER-part6-seam-route: master conflicts resolve with master-preservation, plain merges; do not copy part5 catalog/capabilities beyond existing stand-in base.
- Earlier explicit carries: fingerprint matching purge-mirror; byte-order field-usage, read-enrichment/files/takes only; no new broad cross-part carry.
- EMBER-part6 report items / scope rule: final cut only own source plus concrete part6 prerequisites, ~15K added source per slice; tests/fixtures excluded.

## Pushed heads and no-undo
- First WIP848ca507b74da2bb106c1192fb7b9bfbf1f76152: typecheck PASS; master-preserved PASS0/0.
- b44f66161b8a95816ba7258da21b30761c003c62: BAD intermediate; deleted master's sync-fence test. Do not use alone.
- Last pre-rotation WIP922538c5315082af96aca03595d250483b46091f restored the file: master-preserved PASS0/0; no master deletions.
- Exact922 sync-fence full file PASS2/0 PGLite+Postgres; fixture includes upsertFenceTrendRunRecord via existing SQL helper. No assertion weakened.
- Rotation head is this commit on vorflux/part6-stack-wip, with backup vorflux/part6-backup-<this-head-first10>.
- Rotation commit preserves all local branch/worktree heads and unfinished snapshots as parents, without merging their unfinished source into its WIP tree.
- Final trusted-master preservation runs before both pushes; receipt /var/tmp/p6/rotation-final-master-preserved.log.

## Six required report answers
1. Timeline: inherited stand-in base cc2d14db03 changed event rendering, plain-date ordering and current_date to UTC. Artifact197593 WAS the real cause/fix; applied acf7e22165e90237bab9c9fae675cf44efcea3da. Exact cut848ca507b74da2bb106c1192fb7b9bfbf1f76152 PASS23/0 total (11 PGLite+11 Postgres+comparison), not per arm. Log wip-timeline-date-parity.log.
2. Bases: all reconstructed slices use master37c3d2c1fa968a0791f30a1715ed0747c8f674c7 plus reconstructed stand-in5.x, not actual91cd463e66. Earlier basefc230935d6c07712f6d236e37d4236230dbe9fea; master plain-merged5f5b106b44. Real91cd unavailable locally/API; do not claim comparison. Available published part5 end124b66c19f2629cef0c5a322577b65dd185369c2 control passes visibility4/0.
3. Visibility: inherited5.7/5.8 typed methods bound underneath the SQL-recording/fault wrapper, bypassing caller executeRaw. SQL callers now use existing shared SQL helpers with caller-visible executor; Rust remains typed. Unchanged master test PASS4/0 PGLite+Postgres at848ca507b74da2bb106c1192fb7b9bfbf1f76152; also integration16582f3abc. Tested fix b6216c25c81a2fa81b3002ec79472d6e89b75cb2.
4. Concept: masterfc230935d6 ten isolated counts:6/0,6/0,6/0,6/0,6/0,6/0,6/0,6/0,6/0,6/0. Cut848ca507b7 ten isolated counts identical. Master full cycle1 is INCOMPLETE; concept file within it6/0; cycles2/3 not run. Cut full cycles1/2/3 NOT RUN. No flake verdict. Runner stopped for rotation, resume per-file JSON receipts; do not count partial cycle as full.
5. Segmented semantic near-ceiling: solo PGLite1/0 and solo Postgres1/0 on acf7e22165 (same integration source); CARGO_PROFILE_TEST_DEBUG=0, CARGO_TARGET_DIR=/var/tmp/p6/w/integration/rust/target. dmesg denied Operation not permitted, so OOM cause unverified. Final cut rerun still open.
6. AP2 rows6.1,6.2,6.3,6.4,6.5,6.6 map slice1;6.7 slice2;6.8 slice3. ALL PENDING-AT-CUT, none fully checked at a final scoped slice. Broad WIP typechecks/parity are not final witnesses. Ledger path src/core/rust-engine/members/ledgers.ts; strict totals unchanged.

## Required members / tests
- countFactRelinkOutcomes and countUnlinkedFactStats:6.8 caller src/commands/doctor/checks/unlinked-facts.ts; chain already in WIP but populated parity OPEN. No new member edits made. Historical fixture c213c9d27c:test/engine-parity/facts-doctor.test.ts needs verified restoration and real3arm runs.
- readExtractRollup7d:6.8 caller src/commands/doctor/checks/extraction-sync.ts; store-members/doctor-derived.ts and members/doctor.ts; retain registration, populated parity OPEN.
- listClosedConsolidationTies: leaves7.5 WITH interface/delegates/facts member/store/access/owner-read registration. Only explanatory restoreConsolidationTie string may mention it. No part6 parity claimed.
- Part7 requested common(storeFtsConfig), private-provenance, fact-visibility, dream-cycle already in stand-in base. Horizon takes-reads units explicitly promoted6.7 with focused take-horizon-foundation.test.ts; real3arm1/0 integration evidence, final scope witness OPEN.
- Whole-file deferred tests absent, not skipped/todo. sync-fence master regression must NEVER be deferred again; restored to first-slice plan with all supporting members.
- Required body lines: “Rust member creation through the transcript archive check lands with part 8.4”; “the repair byte-order test file lands with part 7.5 and its callers”.
- Other required losses: “Rust fingerprint check unverified”; “On the shadow child and the shadow replay, seeded reads with suppressFlagged now refuse by name (suppress_flagged_unseeded) instead of comparing.”; “On a second process, write-request receipts carry no health facts, the same as today.”
- Fingerprint SQL proof12/0 total (6+6), not Rust. Field-usage PG3/0 afterbyteorder; PGLite did not fail first. Carry body phrases retained in reports/rulings-current.txt.

## Final-cut scope inventory (provisional, NOT a verified manifest)
WIP extras allowed. This list records the latest proposal; exact dependency closure remains open in scoped66.
- `rust/crates/gbrain-napi/src/families/trust_tier_reads.rs` — stays: src/core/core-memory.ts via listCorePageRows (Rust dispatch); consumed symbol/member: list_core_page_rows.
- `rust/crates/gbrain-store/src/trust/tier_reads.rs` — stays: src/core/core-memory.ts via listCorePageRows -> N-API Brain::list_core_page_rows -> Store::list_core_page_rows; consumed symbol/member: list_core_page_rows returns revision + fact-purge-aware withdrawn.
- `rust/crates/gbrain-store/tests/trust_tier_reads.rs` — stays: Compile/test closure for the changed Store::list_version_trust_tiers signature in trust/tier_reads.rs; kept in the same Rust test cut; consumed symbol/member: VersionTiersQuery call-site compatibility (full-file move needed for cargo test --all-targets).
- `src/commands/call.ts` — leaves to 9.4 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/apple-contacts/person-facts.ts` — leaves to 7.1 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/belief/append.ts` — stays: src/core/persistence/concept-rebuild.ts; consumed symbol/member: markBeliefCommits.
- `src/core/belief/coverage.ts` — leaves to 8.5 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/belief/purge-mirror.ts` — stays: explicit compatibility carry; original 7.3
- `src/core/cli-socket/peer-cred.ts` — leaves to 9.4 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/connectors/db-cursor.ts` — leaves to 8.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/eligibility/explain.ts` — leaves to 8.5 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/engine-sql/connector-db-cursor.ts` — leaves to 8.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/engine-sql/facts-purge-plan.ts` — leaves to 7.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/engine-sql/field-usage.ts` — stays: explicit compatibility carry; original 9.4
- `src/core/engine-sql/files.ts` — stays: explicit compatibility carry; original 8.3
- `src/core/engine-sql/purge-verify.ts` — leaves to 7.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/engine-sql/version-prune.ts` — stays: src/core/facts/fence-fact-append.ts via tx.pruneHoldingPageVersions; consumed symbol/member: pruneHoldingPageVersions.
- `src/core/extraction-lag.ts` — stays: src/core/ops/graph-rank.ts; consumed symbol/member: readExtractionLag.
- `src/core/facts/contested-claims.ts` — leaves to 7.2 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/facts/fence-fact-append.ts` — stays: src/core/persistence/memory-prepare.ts; src/core/persistence/prepared-maintenance.ts; consumed symbol/member: prepareFenceFactAppend, prepareFenceFactCreate, prepareFenceRowRetirement, heldRowsInVersions.
- `src/core/facts/meta-hook.ts` — leaves to 7.2 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/facts/purge-plan-statements.ts` — leaves to 7.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/facts/similar-active.ts` — stays: src/core/persistence/memory-mutations.ts; consumed symbol/member: similarActiveAfterForget.
- `src/core/facts/single-prepare.ts` — stays: src/core/persistence/memory-prepare.ts; src/core/persistence/memory-mutations.ts; consumed symbol/member: assertFactNotWithdrawn, decideReplacement, decideSingleFact, prepareFactEmbedding, replacementVisibility.
- `src/core/facts/unfenced-facts.ts` — stays: src/commands/doctor/checks/fence-integrity.ts; consumed symbol/member: auditUnadoptableFacts, planUnfencedFacts.
- `src/core/facts/withdrawal-discovery.ts` — stays: src/core/persistence/effect-targets.ts; consumed symbol/member: discoverWithdrawalTargets, withdrawalDiscoveryFailure.
- `src/core/facts/withdrawal.ts` — stays: src/core/persistence/memory-mutations.ts; src/core/persistence/service.ts; src/core/persistence/facts-maintenance.ts; consumed symbol/member: isFactWithdrawn, planFactWithdrawal, withdrawnFromDetail.
- `src/core/generations/adapters/take-rows.ts` — leaves to 8.6 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/generations/fence-evidence.ts` — stays: part6 memory preparation -> fence append/unfenced facts
- `src/core/generations/fence.ts` — stays: src/core/generations/fence-restore.ts; src/core/persistence/takes-prepare.ts; src/core/persistence/sync-status.ts; consumed symbol/member: fenceName, fenceSlugOf, readFenceBlocks, clearFenceHold, fenceOwnerKey.
- `src/core/generations/publish.ts` — stays: src/core/persistence/atom-maintenance.ts; consumed symbol/member: lockGeneration.
- `src/core/import-file.ts` — stays: src/core/enrichment-service.ts; src/core/persistence/page-prepare.ts; src/core/persistence/import-prepare.ts; consumed symbol/member: importFromContent, verifyPageReadable, importCodeFile, importImageFile.
- `src/core/ops/context.ts` — leaves to 8.2 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/ops/files.ts` — leaves to 8.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/ops/get-page-projection.ts` — leaves to 8.1 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/owned-folder/remove.ts` — stays: src/core/persistence/page-mutations.ts; consumed symbol/member: assertOwnedPagesUnchanged.
- `src/core/persistence/forget-prepare.ts` — stays: src/core/persistence/memory-mutations.ts; src/core/persistence/service.ts; consumed symbol/member: readForgetTarget, refuseForgetReachingOtherCopies, ownerReachesFact, prepareForgetMutation.
- `src/core/persistence/purge-parks.ts` — leaves to 7.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/repair/origin-carry.ts` — stays: src/core/persistence/page-purge.ts; src/core/persistence/concept-rebuild.ts; consumed symbol/member: midPurgeHold, parkUncarriedInPurge.
- `src/core/rust-engine/owner-ipc/client.ts` — stays: src/core/persistence/provider.ts; consumed symbol/member: rustOwnerServesPersistence.
- `src/core/rust-engine/owner-ipc/election.ts` — leaves to 9.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/rust-engine/owner-ipc/server.ts` — leaves to 9.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/rust-engine/store-members/embedding-install.ts` — stays: src/core/persistence/effects.ts; src/core/persistence/effect-facts.ts; consumed symbol/member: readEmbeddingCompletion, lockEmbeddingSwitch, lockEffectClaimRow.
- `src/core/rust-engine/store-members/extraction.ts` — stays: src/core/extraction-lag.ts (through BrainEngine.readExtractionLagCounts); src/core/ops/graph-rank.ts; consumed symbol/member: readExtractionLagCounts.
- `src/core/rust-engine/store-members/facts-purge-journal.ts` — leaves to 7.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/rust-engine/store-members/facts-purge-probe.ts` — leaves to 7.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/rust-engine/store-members/facts-purge-receipt.ts` — leaves to 7.3 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/rust-engine/store-members/keyword.ts` — stays: src/core/enrichment-service.ts; src/core/persistence/bounded-reads.ts; consumed symbol/member: searchKeyword, findByTitleFuzzy.
- `src/core/rust-engine/store-members/search-filters.ts` — stays: required keyword adapter import
- `src/core/rust-engine/store-members/vectors.ts` — leaves to 8.2 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/search/alias-fanout.ts` — leaves to 8.2 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/search/evidence-delivery.ts` — leaves to 8.2 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/search/read-enrichment.ts` — stays: explicit compatibility carry; original 8.2
- `src/core/source-resolver.ts` — leaves to 8.2 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/sources-ops.ts` — leaves to 8.4 (provisional; restore if a concrete part6 dependency is proved)
- `src/core/trust/fence-append.ts` — stays: part6 memory preparation -> fence append/unfenced facts
- `src/core/trust/supersede-handlers.ts` — stays: src/core/persistence/memory-prepare.ts; src/core/persistence/memory-mutations.ts; src/core/persistence/takes-prepare.ts; consumed symbol/member: supersessionGuarded, guardRemoteForget, recordContestedFact, ownerAcceptedTake.
- `src/core/write-gate-store.ts` — stays: src/core/persistence/memory-prepare.ts; src/core/persistence/page-append.ts; src/core/persistence/semantic-pages.ts; src/core/persistence/takes-prepare.ts; consumed symbol/member: decideFactWrite, decideTakeWrite, recordWriteGateHold, recordPageGateReceipt.
- `src/shadow/adapter-files.ts` — leaves to 9.2 (provisional; restore if a concrete part6 dependency is proved)

The preliminary scope audit missed transitive dependencies. Scoped debugger restored owner-IPC source compatibility and six dependency files; its exact report takes priority over provisional leaves above. Scoped owner/entity/protected-sync smokes35/0; mandatory client still red, missing implicit-source context in commands/call.ts identified but not changed. Typecheck open.
Read reports/part6-late-owner-dependency-closure.json, scoped-engine-regression/*, rotation-scoped-state.txt. Do not blindly apply the old proposal.

## Verification / unfinished work
- Broad final66 closure typecheck PASS / final66-closure-tsc5.log. Mandatory owner-client5/0,75 assertions after provider/local-client+47member closure; forwarded29/0; doctor6/0; own links41/0 jobs16/0 entity4/0 across real engines.
- final67 typecheck fixedPASS; final68PASS. Not final scopes. Source added last measured10651/5363/4396 before latest promotions; remeasure after scope closure.
- Latest broad verify106pass4fail1skip occurred before delimiter/regen/ceiling fixes. Exact corrected typecheck laterPASS; latest full verify NOT rerun. Guard baselines must preserve master reviewed rows and shrink; never loosen strict totals.
- Source/guard fixes preserved uncommitted in final66 snapshot parent; scoped66 still has typecheck/owner safety failures. No final PR-cut ready.
- Full PostgreSQL gates, all three final witnesses, module/function/regen/B1 per final commit,3full-suite repetitions both SHAs, member populated parity and final scope audit remain OPEN.

## Local preservation and environment
- All local commits/worktree heads are rotation parents; unfinished worktree snapshots below. They preserve work, not accepted code.
- final66 snapshot `4f400929e208f62087c25c2ec8b2a65987842afd` tree `73a2a72c4bed816b6eacbd95f878fb1254329fe2`.
- scoped66 snapshot `a5122baa4d56936993e866b670feffd39c76189f` tree `d4d636a06da710ebab5057f75bdcc9ba4f0e2132`.
- final67 snapshot `2fd6b009df57f18c4fff650562de2b8de13453dc` tree `dc745e7034d040b7d7b7c257aab9447e4f92ff1e`.
- final68 snapshot `3a93bcb3c957d59b5057c797a2946f9bdb8b9acf` tree `a45a9b1d9724c94a951c709dfb5605e03d860226`.
- Main checkout /code/garrytan/gbrain stays untouched. Worktrees under /var/tmp/p6/w: integration, final510/final66/final67/final68, scoped66, wip-repeat(848ca), wip922, master-repeat(fc230), memberfix(clean922), rotation; older current*/base/mid/top/x trees are stale.
- Bun1.4.4 /var/tmp/bun144/bun-linux-x64; node typecheck needs12GB, one at a time. TMPDIR=/var/tmp/p6/unc/tmp. Never /tmp.
- Addon symlinks point to w/top/rust/target/addon/gbrain_engine.linux-x64-glibc.node; NEVER overwrite through symlink. Separate actual CARGO_TARGET_DIR per build; last solo uses integration/rust/target.
- All private Postgres5499-5505 STOPPED for rotation. PG17 data pg/data and pg5500..5505/data; trust auth, C.UTF-8, not en_US coverage. No machine/service left running by this worker.
- Stopped master full-suite runner /var/tmp/p6/bin/full-suite-repeat.py; JSON per-file receipts in concept-full-master-1; resume, do not rerun completed files blindly. Remaining logs/reports/plans in /var/tmp/p6. They are local scratch, not guaranteed on successor machine.
- Exact current plan /var/tmp/p6/plan-current.json; provisional scoped plan plan-scope-final.json; original cut-plan-p163.json. Preserve generated config corrections when recutting.
- Backup same-head branch preserves every local commit through parents. No rebase, force push, PR, CI or Minder authorized. At successor start verify origin WIP and master; run trusted master checker BEFORE any normal push.
