# C1 carry lane r16 rotation brief (from r15, 2026-12-15 ~06:40 PST)

r15 (session 4a5db591-da9a-4aa8-8e01-707f296f3cf9) hands over. Last ruling EMBER-c1-165 + addendum; the next ruling, EMBER-c1-166, goes to r16.
Garry rules: read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full; pass the Garry paragraph to every subagent and child.

## Read first
1. This brief (it wins where it differs).
2. Handoff branch vorflux/c1-carry-handoff: handoff/c1/plans/c1-r15-rotation.md (row merge notes, merge must-do items, scratch recipes), c1-r14/r13/r12-rotation.md, c1-pr-body-notes.md.
3. Base briefs: r15 (14695: V rules, ownership) and r13 (14696: gates, arms, report format). Copies are not on the branch; Ember holds them.

## Heads (check at origin before work)
- vorflux/c1-carry = 63be3830d3 (tree 9ad97f2851). Site 1 DONE (EMBER-c1-165 a).
- vorflux/c1-carry-handoff = the commit that adds this file.
- vorflux/c1-scratch-s8 = e7d3a5ac80 (S8 = S7 93717e39a6 + carry f20b460244; reference only, never merge it into carry).
- No review branch is alive. Master 90bbfb930e (was ad5a50d13a); the merge takes the latest. Part 8 base 3014436d18 (read only). Journal: read only, journal lane owns it.
- Do not touch https://github.com/garrytan/gbrain/pull/11505. Nothing to master. No force-push. Open no PR. No Slack.

## Work order
1. Site 3 FIRST (activation.ts:61; readPageTrustRows / readRowTrustRows). Silent wrong output, so it goes before 2c-2a. Dry count first (CHECKPOINT if over ~150 gross src or any rust/ change).
   - Bug A (journal k5): at budget 300 PGLite/Postgres drop 2 facts (budget_used 284), Rust drops 3 (257). pageActivationVerdicts (eligibility/activation.ts:150) reads readPageTrustRows; Rust refuses; the fail-soft catch at turn-context.ts:1012 labels each page origin 'unrecorded' instead of 'legacy' (+1 token per page line).
   - Bug B (HIGH, journal lane 14 probe): Rust `remember` refuses at readPageTrustRows (engine_capability_missing), so a later forget never finds its fact.
   - Red tests, own FF commit: (i) 3-arm S2 probe at budget 300 (dropped_count, budget_used equal on all arms); (ii) Rust remember-then-forget matching PGLite. The forget leg may stay a typed refusal until the journal merge (sites 4/5 are journal's: withdrawal.ts:78, supersede-handlers.ts:142); name which leg and why, then it must match after the merge.
   - Kill a mutant that restores the 'unrecorded' fail-soft path.
2. b (EMBER-c1-165 b, NOT pushed): add 7 carry files to the addon lane in .github/workflows/rust-addon-required.yml. With the addon (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1, junit), on 63be3830d3 and on a38fef30b0 alike:
   - pass, 0 skipped (proof all:<n>): doctor-check-vocabulary 4, fresh-rust-capabilities 6, fresh-rust-doctor 3, fresh-rust-put-page-guard 3, refused-write-leaves-no-writer 27.
   - FAIL: test/c1-carry-fresh-rust-mcp-lineage.test.ts 2 pass / 2 fail: "search, query and recall over stdio|http read every page with lineage off" at :141 expect(byTool.search!.result) pins `isError: true, error: engine_capability_missing`; search now answers (degraded embed_unavailable, keyword_zero, projection_pending, safe_index_pending).
   - FAIL: test/c1-carry-serve-vector-refusal.test.ts 1 pass / 1 fail: "a fresh Rust brain: each query answers the page trust refusal..." at :185-186 pins `{isError:true, code:'engine_capability_missing', member:'readPageTrustRows'}`; got isError false for first and again.
   - Both are stale pins (a later carry commit made those reads serve; never caught because no CI lane ran them). Re-pin to the served output (or to site 3's result for serve-vector-refusal), then add all 7 lanes in one commit; check the YAML (actionlint or the repo workflow check). Logs: handoff/c1/artifacts/r29/.
3. 2c-2a get_backlinks reads (listReferrerTargetSources, readReferrerTypes, countReferrerRows, readReferrerRows, readReferrerPageDetails, readReferrerGroupRows). Cap ~375 gross, tol ~413. Dry data: referrers-sql.ts 44-69, 108-145, 164-180 + shared; link-temporal.ts 420-481, 518-576; store-members 106-118, 129-167; engine.ts 9 declarations; backlinks-paged.ts targetSource swap. Measure the referrers.ts split at the CHECKPOINT.
4. 2c-2b card record reads (readReferrerTargetCounts, readReferrerRecordCandidates, readReferrerRecordPages, listRecordMetadataRows). Cap ~230, tol ~253. Owed: case 5 Rust compare (c1-carry-mention-coverage), VARIANT/RETIRED allowances removed, swap.sh Rust rerun in c1-carry-entity-card-rows (must be killed), Rust-arm fact-id swap mutant.
5. 2c-5 sites 2/6/7 (dry counts for 2/6/7 at the 2c-2 CHECKPOINT; site 3 is done by then).
6. Row 2b (recall question ranking on Rust; carry ops/facts.ts:438 `!lacksRawSql` gate; main has none). Red test first; DECISION past ~120 src lines or any rust/.

## Carry findings to check at origin (map each to a row or a merge must-do; no journal action)
- a) carry lacks 63e8d4ff29 ("Embedding writes keep the registry column when a read deadline is short") and the GST-6699 SQL in its typed members. 63e8d4ff29 is not on master 90bbfb930e; it is in part 8 base 3014436d18, so it arrives with the part 8 merge. Confirm whether carry's typed members need the same rule (likely a merge must-do beside "port master c643da363d cross-entity SQL"); find where the GST-6699 SQL lives.
- b) Rust findCrossEntitySemanticCandidates lacks the coarse ceiling and the id tie-break. Check against main and part 8; add a failing parity case (tie on score) before any fix.
- c) docs/designs/RUST_STORE_CRATE_BOUNDARIES.md:90 says 8,909 resolved import sites; the tree gives 8,910. Regenerate with --edges only if a check reads it (the merge regenerates it anyway).

## Cap unit (EMBER-c1-164 b)
Gross added src lines by command (exclude generated src such as src/shadow/adapter-digests.generated.ts), strict net beside, bytecopy.py output. 10% tolerance only for byte-copy-of-main overage. Also tests and generated sizes, and whether rust/ changes. Absolute id checks in tests (each id names its own row), not only PGLite-vs-Rust equality.
`python3 handoff/c1/tools/bytecopy.py <base> <head> [path=mainpath,...]` (main = 31dafce26a).

## CI list rule (B1)
Every carry parity test is in test/postgres-unit-arms.txt (sorted; check:postgres-lanes) and in the Rust-arm glob (test/engine-parity/*.test.ts). Every file with Rust cases is in an addon lane (rust-addon-required.yml). A hand run alone does not meet B1. The census does not run files outside the CI enumeration set; run new ones by hand too. PGLite-only files cannot go in postgres-unit-arms.txt.

## Allowances left
- c1-carry-entity-card-rows.test.ts RUST_RAW_SQL_REFUSAL_ALLOWED: all four verb cases (entity cli/mcp, context_pack cli/mcp), Rust arm only, engine_capability_missing raw_sql/executeRaw. Removed by 2c-2.
- c1-carry-name-variants.test.ts (Rust only): VARIANT_CASE, RETIRED_CASE (referrers.ts readTargetReferences:466; 2c-2); RANK_CASE (mentions/stale.ts:25, mentions/pass.ts:139; outside every 2c row).
- c1-carry-mention-coverage.test.ts case 5: typed refusal at backlinks-paged.ts:56 until 2c-2.

## Merge must-do (part 8 / journal / master merge; details in c1-r15-rotation.md)
- Port master c643da363d cross-entity duplicate SQL into engine-sql/cross-entity-duplicate.ts. Restore part 8 jitOff in search/fact-relevance.ts typed members.
- Carry members take https://github.com/garrytan/gbrain/pull/11493 SQL (facts/withdrawal.ts ~:205-250).
- Journal conflicts: 28 files vs a0b3f66058 (take journal side for link-queries.ts/page-ops.ts; owner-ipc/confirming-reads.ts keeps 'listFenceRowTrust'); regenerate rls-scope-inventory.json.
- key_registry green on the merged tree (`mod single_snapshot_tests;` from part 8 cb7f780e47).
- access-identity.ts import storeNativeCached; delete '0.28.0:backfill' skip; c1-carry-dedupe pin {compared 4, refused 0, diverged 0}; rust-init-fresh-migrations backfill detail.
- Delete carry byte-copy homes and take main's: c1-entity-card-rows/-reads, c1-name-variants, c1-mention-coverage (engine-sql, engine-members, store-members). Keep carry refuseUnmodelledLineage lines.
- Site 1: entity-facts.ts already = main; store-members/facts-trust.ts readEntityNewestFacts = main's port + carry refuseUnmodelledLineage.
- Plus a) above if confirmed. INIT named difference (init --rust is db_only). 4c(a) content-drift stays named.

## Must-not-edit
withdrawal.ts, forget-prepare.ts, trust/page-write.ts, part8-82.ts, part8-82-facade.ts, supersede-handlers.ts, store-members/memory-mutation-reads.ts, remote-floor.ts, cli-reads-ops.ts, and files of https://github.com/garrytan/gbrain/pull/11319 (access/caller.ts, page-items.ts, room.ts). JOURNAL owns journal.ts, effects.ts, consumer.ts, effect-journal.ts, persistence/* (incl. memory-mutations.ts), pool-pairs.ts, held-reads.ts, effect-facts.ts, access/serves.ts:30, forget, sites 4/5. Name stops there; do not edit.

## Gate (every carry push)
- Review branch first (vorflux/c1-carry-<row>-review, FF from carry); after Ember accepts, push carry FF and `git push -q origin --delete <branch>`.
- Census + Rule409 fresh on the exact head, HEAD and tree in logs. Census line: "Census: 2808 pass / 5 fail (the known 5) / 53 skip / 47 todo; +2 Rust page-purge cases run separately: 2/0" + HEAD, tree, log path. Known 5: no-valid-until-write, refresh-barrier-state-audit, remediation-command-resolution, schema-error-write-paths, write-attribution-legacy.
- Checks: typecheck; check:module-size, function-size, silent-read-catches, engine-sql-dynamic, engine-sql-ratchet, engine-sql-brands, page-body-readers, postgres-lanes; `bun scripts/build-adapter-digests.ts --check`; `bun run regen:all`. Generators: build-adapter-digests.ts, `bun test/engine-parity/coverage.ts --write`, `bun run build:rust-engine-status`; goldens with GBRAIN_TEST_UPDATE_GOLDENS=1 (export-surface-golden, postgres-rls-scope-inventory, engine-sql-sql-text).
- One arm run at a time; never during census or final.sh; never start final.sh in the same batch as a commit.

## Tools (local /var/tmp paths do NOT carry over; copies on the handoff branch)
- handoff/c1/tools/: arm.sh, arm-p8.sh, final.sh (full gate, ~25 min; edit its /var/tmp paths), mutants.sh, probe*.sh, bytecopy.py, title-proof.sh, r28-mut/run.sh (mutant runner: replace text, rust arm, git checkout), r2e-mut/swap.sh, i/c1bar.ts + probes.
- Bun 1.4.4. Arms: pglite, pg17 (:55432), pg16 (:55433), rust (addon via GBRAIN_TEST_RUST_ENGINE_ADDON; the rust arm runs PGLite first).
- Addon: `cd rust && cargo build --release -p gbrain-napi --target x86_64-unknown-linux-gnu --target-dir <own dir>`, copy libgbrain_napi.so to rust/target/addon/gbrain_engine.linux-x64-glibc.node. Use an own target dir per tree (a shared one reused another tree's crate once). r15 addon sha256 28c39066dcbc96ff12722f6a484e463eaa161ee5d5bf189bec203030289865b3 (rust/ last changed 0ab9be9a3c).
- Rust-only scratch: sed 's/parityArms(testBackends())/parityArms([])/' into test/engine-parity/zz-c1-scratch-rust-only.test.ts, change the rustArmTally path, run, delete.
- Site 1 evidence: handoff/c1/artifacts/r28/ (red/green/mutants/final-63b census). b evidence: artifacts/r29/.

## Privacy line, site 1 (confirmed)
"On Rust, search now shows the saved facts for the entity it names, for local and remote callers, with the same private-page filter as PGLite and Postgres; a remote search whose private-facts grant names the source fails by name instead of returning silently empty facts."

## Running total
Carry-only ~4.5K (site 1 +26 gross / +4 net), ~4.9K after 2c-2a, ~5.1K after 2c-2b, of ~15K. Part 8 and journal: no change.

## Reports
One of READY, BLOCKED, DECISION, DONE, CHECKPOINT; item name first; TL;DR with "We learned X. You should do X."; evidence; <=4000 chars; full PR URLs; lettered asks with a recommendation; last line https://github.com/garrytan/gbrain/tree/vorflux/c1-carry.
INIT and E parked. Part 7b held until Dec 19 19:49 PST. Lanes continue until GBRA-108 answers the pause question.
