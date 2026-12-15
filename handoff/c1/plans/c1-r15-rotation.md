# C1 carry r15 rotation notes (2026-12-14 ~22:30 PST)

r15 replaced r14. Briefs: 14695 (r15, order at line 40), 14696 (r13 base; items 3-6 at lines 45-52, INIT at lines 53-59, "Not carry's" at line 33). Latest ruling EMBER-c1-149; next is EMBER-c1-150. Gates, Rule409 commands, machine notes and standing rules are unchanged from c1-r14-rotation.md, c1-r13-rotation.md and c1-r12-rotation.md; read all three.

## Heads at rotation
- origin vorflux/c1-carry = d69e66ccea (tree 89bd867a54). Item 6 ACCEPTED (EMBER-c1-149). Nothing new on carry since.
- origin vorflux/c1-carry-handoff = this commit.
- Read only: part 8 preserve 3014436d18 (origin vorflux/part8-preserve-760e06551d), journal 882832852e. Do not touch PR 11505.
- Local only, never push: vorflux/c1-carry-a (d69e66ccea), vorflux/c1-scratch-merge, vorflux/c1-b-case, vorflux/c1-p8-scratch (de58e72f02), vorflux/c1-p8j-scratch (9f77fb2d58). Delete them with the branch tool (bash `git branch -D` is blocked).

## Open items
- INIT (EMBER-c1-149 ask a): all items classified (M) on a LOCAL scratch; none needs a part 8 file edit. DECISION sent as report22. Carry builds nothing until Ember rules.
- E (init --rust then apply-migrations, no partial 0.53.0 rows): depends on part 8 (withoutRustDeferred, '0.53.0:inventory'). Part 8's test "apply-migrations after init defers 0.53.0 every run" covers it on the scratch.
- 4c(a) content-drift: Rust `embed --stale` still warns "content-drift sweep (all) FAILED ... raw_sql" (content-drift-sweep.ts:106 lockState). Named byte difference in 06-embed-stale.out (state failed, checked 0). Unchanged on every head; do not build the page-embedding lease.
- Held: routing-federation.ts:189/:257, core-health.ts:604. Part 7b holds until Dec 19 19:49 PST; part 8 is stopped (bake-off).

## Scratch merge recipes (worktree /var/tmp/c1/wt-p8)
1. Carry + part 8: from d69e66ccea, `git merge 3014436d18` (24 conflicts; part 8 carries master to 83014ab14e, so this is also a master merge). Resolutions:
   - v0_28_0.ts C1's side; rust-fresh-skip.ts delete '0.28.0:backfill', keep '0.22.4:audit' and '0.11.0:smoke'; test/rust-init-fresh-migrations.test.ts backfill `complete` with "extract-takes scanned 0 pages; 0 had fenced takes; upserted 0 rows".
   - init-rust.ts merged: one race guard (carry's "This open did not create it", extended by part 8 d3fe63bece throughOwner). test/rust-init-concurrent.test.ts keeps both tests.
   - facts-recall.ts part 8; facts-trust.ts carry ORDER BY + part 8 jitOff; embedding-readiness.ts carry + resolveWriteEmbeddingColumnFromEngine; get-page-projection.ts imports merged; facade-members.ts readPageSizeRows via unscopedExecutor(refuseAborted(exec)).
   - cross-entity-duplicate.ts carry typed side + imports (boundedReads, ClaimPhaseClock, withReadDeadline). LOSS: master c643da363d SQL not ported to engine-sql/cross-entity-duplicate.ts.
   - fact-relevance.ts carry typed side. LOSS: part 8 jitOff raw versions dropped.
   - timeline-projection.ts part 8 (`id: Number(row.id)`); part8-83.ts carry policy + `await refuseUnmodelledLineage(brain, 'readSourcesNotReadable', policy)`; shadow/evidence.ts union + resolveAliases line.
   - rust-cli-parity.serial.test.ts carry runSetup + `if (rustArm === 'on') await stampOnce();`, both blocks.
   - pregate-allowlist-cache-keys.test.ts carry (RISK: CENSUS pin vs part 8's _classification.json, not run).
   - rust-addon-required.yml and serial-files.tsv union; structural-suites.tsv carry; engine-raw-sql-baseline.tsv part 8; pregate.json, RUST_STORE_CRATE_BOUNDARIES.md, status.md, rust/README.md carry; generated files `--ours` then regen.
   - Commit ec1fca7484 (tree 612bb1e4af). Then de58e72f02 (tree 35ef3eb612): dedupe stale-apply compared on Rust, pin 3->4, rustKnownGap removed.
2. + journal: on branch vorflux/c1-p8j-scratch from de58e72f02, merge /code/c1-scratch a3ff253948 (8 conflicts: link-extraction.ts rethrowEngineRefusal then rethrowInterruptedLinkRead; facts-trust-reads.ts imports without checkPgIntegers; evidence.ts union; part7 tests journal side; module-size-limits.tsv journal; engine-raw-sql-baseline.tsv HEAD; plugin `--ours`), then `git merge --no-ff 882832852e` (clean), regen -> 7f2af8b3e7. Typecheck then failed once (access-identity.ts:53 storeNativeCached not imported); fixed in 9f77fb2d58 (tree 4bb3678359), typecheck rc=0.
3. Each scratch: `bun install --frozen-lockfile` (wt-p8 needs a real node_modules, else regen fails on js-yaml), `bun run regen:all`, digests, coverage, then `cargo build --release -p gbrain-napi --target x86_64-unknown-linux-gnu --target-dir /var/tmp/c1/target-scratch`. Addons: /var/tmp/c1/addon-p8.node 5e74384e...4f81, /var/tmp/c1/addon-p8j.node b1266602...bcc0.
4. Arms on the scratch: `C1_ADDON=<addon> bash /var/tmp/c1/arm-p8.sh <arm> <absolute log> <files...>` (stamps HEAD/TREE/addon). Probes: /var/tmp/c1/i/probe-p2.sh (TAG, ENGINES, ADDON, REPO, INIT_EXTRA) and probe-e2.sh (+INSPECT=/var/tmp/c1/i/inspect-p8.ts). Compare Rust with `init --pglite --db-only`: init --rust is always database-only.

## Logs (/var/tmp/c1/i/)
p8-merge.log (in /var/tmp/c1), p8-regen.log, typecheck.log, clippy.log, build.log, dedupe-{pglite,pg17,pg16,rust}.log, mig-{rust,pg17,pglite}.log, mig-lane-pg17-rust.log, tally-rust.log, tally-pgldb.log, p8j-merge2.log, p8j-merge3.log, p8j-regen.log, build-j.log, typecheck-j.log (rc=2), typecheck-j2.log (rc=0), clippy-j.log, j-{rust,pg17,pglite}.log, probe-p8j-rust.log, probe-p8j-db.log, probe-e-p8j2-rust.log, probe-e-p8j2-db.log. Probe outputs: /var/tmp/c1/i/<TAG>-out-<engine>, /var/tmp/c1/e/<TAG>out-<engine>.

## Gates (last on carry d69e66ccea, /var/tmp/c1/d/final-run.log)
Census 2808/5 (known 5), +2 Rust page-purge cases run separately: 2/0. Rule409 absence 2/0, reachable pg17 2/0, pg16 2/0. Full gate: `bash /var/tmp/c1/d/final.sh`. Run census and Rule409 fresh on the exact pushed head.

## Keep
Worktrees /var/tmp/c1/hwt, wt-trial, wt-gates, wt-p8, /code/c1-scratch (a3ff253948); pg17 database c1v1a; the local branches above; both scratch addons.

## EMBER-c1-150 rulings (for the post-bake-off part 8 merge)
- INIT reference: `gbrain init --pglite --db-only` (carry src/commands/init-rust.ts:22 and :85 `dbOnly: true`). Named difference for the master-merge list and the PR body: "plain `gbrain init` (PGLite) makes a content_directory brain and `gbrain init --rust` makes a db_only brain, so a user who switches sees a different persistence mode (remember writes to the database, not to files)."
- INIT and E are parked. They land only through the real part 8 and journal merges.
- Carry pieces that go into the real part 8 merge:
  1. test/engine-parity/c1-carry-dedupe.test.ts (carry file, new on part 8): the Rust arm pins `{ compared: 4, refused: 0, diverged: 0 }` (line 269 on S2).
  2. test/rust-init-fresh-migrations.test.ts: backfill phase `complete`, detail "extract-takes scanned 0 pages; 0 had fenced takes; upserted 0 rows".
  3. Delete the '0.28.0:backfill' skip key: src/commands/migrations/rust-fresh-skip.ts (key + comment, -4), src/commands/migrations/v0_28_0.ts (import + held-here skip branch, -6), and the 'skipped no_pages_to_backfill' row in the test's expected map.
  4. src/core/rust-engine/store-members/access-identity.ts:28 import storeNativeCached from ./private-provenance.ts (the journal merge leaves :53 without it; typecheck TS2304; S2 9f77fb2d58).
- MUST-DO for that merge (were scratch losses 2 and 3):
  - Port master c643da363d's cross-entity duplicate SQL into src/core/engine-sql/cross-entity-duplicate.ts (S1 kept carry's typed members and did not port it).
  - Restore part 8's jitOff behavior in src/core/search/fact-relevance.ts on the typed members listFactsForRelevance / listPoolUnbackedKeys (S1 dropped part 8's raw-SQL jitOff versions).
- Moves since S2, not merged (Ember: do not re-merge now): journal 882832852e -> 4b279d122f (takes-fence grades member, 3 files +29/-16); master -> fd183a15de (#11841, then #11493, which changes the facts publication and entity lookup SQL).
- 4c(a) content-drift stays a named difference.

## EMBER-c1-150 run on S2 9f77fb2d58 (tree 4bb3678359, addon-p8j b1266602)
- Driver /var/tmp/c1/i/c1bar.ts. Logs: /var/tmp/c1/i/bar-pgldb-A.log, bar-pgldb-B.log, bar-rust.log, bar-rust-trace.log (+ trace bar-rust-trace.dbg; the trace run had a temporary uncommitted stack print in src/core/rust-engine/errors.ts, reverted).
- Import smoke: equal (2 search rows, 20 pages). Verbs: PGLite --db-only CLI 31/1 (fence case is the trusted-CLI expected difference), MCP 32/0; Rust CLI 22/10, MCP 21/11.
- Rust refusal stops (all executeRaw raw_sql): verbs/entity-card.ts:369 (entity x3, context_pack); eligibility/stamp.ts:199 <- :94 (recall query, synthesize x2); facts/withdrawal.ts:78 <- persistence/memory-mutations.ts:549 (CLI forget); trust/supersede-handlers.ts:142 <- memory-mutations.ts:527 (MCP forget, MCP forget unknown id); remember-after-forget fails as a consequence. Same raw counts on journal 4b279d122f and master fd183a15de, so the moves do not close them.
- MCP legs: remember/recall equal after the 4-field mask; get equal after also masking effective_date, ingested_at, knowledge_revision, text_projection_revision (volatile on PGLite A vs B). search/query differ on meetings/2026-03-02: Rust drops the timeline chunk window because getChunkWindows(excludePrivate) refuses (rust-engine.ts:540), swallowed at search/evidence-delivery.ts:1276 'fetch_failed' (call :1263). Stored chunks are identical.
- delta .dropped_count 5 (PGLite) vs 6 (Rust); get_page of the conformance entity differs (chars, compiled_truth) after the failed forget.
- test/part7-exact21-caller-output-capture.test.ts 15/1 on S2: S2's facts/write-single.ts:304 expireSuperseded is part 8/master's (Promise<boolean>) with no maintenanceTransaction linkSupersededFact; journal 882832852e's version has it. Named merge item.
- test/pregate-allowlist-cache-keys.test.ts 65/0; test/part7b-74-b-callers.test.ts 16/0.
- Census on S2 (clean tree, addon-p8j): 2815 pass / 17 fail / 53 skip / 47 todo, rc=123, log /var/tmp/c1/i/s2-census.log. +2 Rust page-purge cases run separately: 2/0 (/var/tmp/c1/i/s2-purge-rust.log, GBRAIN_TEST_RUST_ARM=1). Of the known 5 only write-attribution-legacy fails (canonical-projections 5->8, memory-prepare 1->2). Merge items from the other 16:
  - S2 MERGE DEFECT: src/core/engine-sql/facts-recall.ts:163 has journal/carry's `SELECT DISTINCT f.source_id, f.entity_slug` with part 8's `ORDER BY ... COLLATE "C"` (master fd183a15de:54 and part 8 :152 select with COLLATE "C"). PGLite: "for SELECT DISTINCT, ORDER BY expressions must appear in select list" -> recall facts_read_failed. Fails fix-wave-5-integration #5731, operations-source-isolation-matrix ISOLATED memory_recall, remote-privacy-sweep memory_recall [scalar]/[federated]. Fix in the real merge: COLLATE "C" on both select columns, keep includeEnded. The c1bar run did not hit it.
  - part7-exact21 expireSuperseded/linkSupersededFact (above).
  - auto-link-targeted-probe-2544: source-scoped publication probes 0, expected 1.
  - canonical-writer-inventory: engine-sql/facts-trust.ts 10 write refs, ceiling 9.
  - persistence-consumer-idle (JOURNAL): first full tick 9 statements, expected 10.
  - scripts/sql-move-check x7: wanted-links (2), takes (2), timeline (2) copies not byte-equal to origin, + the one-character-change case.
  - test-reads-source-smell: journal-owned test/engine-parity/c1-take-match.test.ts:74 and c1-brain-maturity.test.ts:47,51 need test-reads-source-ok tags.

## EMBER-c1-151 rulings (real part 8 merge items)
- facts-recall.ts (the S2 defect above) is a scratch-merge artifact, not a part 8 finding. Real-merge item: the base sort order is master's, COLLATE "C" on the SELECT DISTINCT columns and in ORDER BY (from https://github.com/garrytan/gbrain/pull/11797, 35247fd397; part 8 3014436d18 :152, master fd183a15de :54). Keep carry's includeEnded. This overrides carry 5289aead78's collation for that query ("database's sort order again, as before").
- MCP get mask: effective_date, ingested_at, knowledge_revision, text_projection_revision differ between PGLite A and B on every get call (leg-get and 3 get_page calls), except CLI get_page ingested_at, which is null on A, B and Rust. No field is equal on A and B and different on Rust, so no named byte difference.
- Master moved after fd183a15de: 3a346bd513 (v0.60.851.0 release, https://github.com/garrytan/gbrain/pull/11862), then 39e0f8d379 (long-prompt pricing tiers, https://github.com/garrytan/gbrain/pull/11588). Master head is now 9646263d7e (replaces 39e0f8d379; EMBER-c1-154). At 2026-12-15 00:30 PST origin/master was one commit later, b843c22206 (https://github.com/garrytan/gbrain/pull/11864), which does not touch withdrawal.ts or confirming-reads.ts. Not merged into carry or the handoff.
- Ask b table (read-only): the serving code for all 4 stops is on rust-engine/main 31dafce26a (and the dead-end part9-9.1-9.4 2116e58b24), first added 2026-11-18..23 in 4e4f533ed7, 86f7e1905c, 6998ccdaf2, 03999ee7b4, d4e27c5fb8; it is on no branch of the master line (master, part 8, part 9 85e94d0649, carry, journal). The rust/ side of each stop is already on carry, part 8, part 9 and journal: each fix is TS only.

## EMBER-c1-152 row 4 merge note (carry red c15ab94ddb, fix 5b5c5174bc; base part 8 3014436d18)
- File: src/core/rust-engine/store-members/chunk-queries.ts (last part 8 commit 6c20f712be). Part 8 holds the old body; carry's hunk in getChunkWindows:
  - takeOptions list: `['sourceId', 'sourceIds', 'chunkSources', 'maxRows', 'excludePrivate', 'requireSafeChunks']`
  - added: `const excludePrivate = await storePagePolicy(brain, 'getChunkWindows', options.excludePrivate, { callerReaders: true });`
  - added: `await refuseUnmodelledLineage(brain, 'getChunkWindows', excludePrivate as StorePrivacyPolicy | undefined);`
  - call: `brain.getChunkWindows(wire, { ...options, maxRows, excludePrivate: excludePrivate ?? null, requireSafeChunks: requiresSafeChunks(opts) })`
  - comments: header line 2-3 and the UNREAD_SCOPE comment.
- `git merge-tree 5b5c5174bc 3014436d18`: chunk-queries.ts merges clean; the conflict list is the same 110 lines as for d69e66ccea (no new conflict). Part 8 storePagePolicy/refuseUnmodelledLineage keep the async carry signatures (private-provenance.ts:406/:600).
- Take carry's side. Keep main 31dafce26a's getChunkPage refusal as is (row 4 is getChunkWindows only).
- Tests: test/engine-parity/c1-carry-chunk-windows-private.test.ts (new), search-private-fence.test.ts getChunkWindows case (now served on Rust, control page added).
- Gates on 5b5c5174bc (tree cae3b0e897), /var/tmp/c1/d/final/: all rc=0; census 2808/5 (known 5), +2 Rust page-purge cases run separately: 2/0; Rule409 absence 2/0, reachable pg17 2/0, pg16 2/0. Scratch S4 = local vorflux/c1-r4-scratch 57d5d94809 (tree 98109fe318) = merge of S2 9f77fb2d58 + carry 5b5c5174bc, addon-p8j. Local only.

### Row 4: the two differences from main that Ember accepted (EMBER-c1-153)
- getChunkWindows awaits the async carry `storePagePolicy(brain, ...)`. Main calls a sync `storePagePolicy(member, ...)`.
- Carry adds `await refuseUnmodelledLineage(brain, 'getChunkWindows', ...)`. It fails closed when the store cannot model the caller's lineage. Main has no such call. Keep both when merging.
- Follow-up commit 57a4e45e9d adds the explicit world-only reader case to c1-carry-chunk-windows-private.test.ts (3/0 on 4 arms).

## Row 1 merge note (listFenceRowTrust; red 98a935a348, fix bdc4cff38d, test seed fecd4504a6, sibling fix 689c14564d, registries bbd84298c9)
- New carry-owned files, byte copies of main 31dafce26a:
  - src/core/engine-sql/c1-fence-row-trust.ts = main engine-sql/cli-reads-ops.ts FenceRowKey, FenceRowTrust, listFenceRowTrust.
  - src/core/rust-engine/store-members/c1-fence-row-trust.ts = main store-members/trust-fence.ts listFenceRowTrust.
  - src/core/engine-members/c1-fence-row-trust.ts (C1FenceRowTrustMembers) = main read-statements.ts:96-97.
  - At the part 8 / main merge, delete these three files and take main's homes. Repoint the stamp.ts FenceRowTrust import to '../engine-sql/cli-reads-ops.ts'.
- stamp.ts: applyFenceRowTrust is byte-equal to main. FENCE_ROW_SQL and its two sql.ts imports are gone. TrustExec adds 'listFenceRowTrust'.
- eval-contradictions/scoped-read.ts:54/:91: Pick adds 'listFenceRowTrust', as main does (main also has 'readGuestMarks', which carry lacks).
- Wiring: engine.ts extends, pglite and postgres facade-members, store-members/index.ts, members.ts 'facts', member-access.ts, confirming-reads.ts.
- Sibling fix 689c14564d, same kind as row 4:
  - page-ops.ts readScope passes `{ callerReaders: true }`, as main page-ops.ts:68. This covers getContentFlagsByPageIds, getUnverifiedExtractionPageIds and getEffectiveDates.
  - link-queries.ts getAdjacencyBoosts passes `{ callerReaders: true }`, as main's scopeOf CALLER_READERS (link-queries.ts:94/:98).
  - Before the fix, Rust MCP search caught these refusals in hybrid.ts and dropped the content-flag warning, the unverified-stub quarantine and the adjacency boost.
- Test seed: on the Rust arm, the write-gate receipt and the trust proposal are written with the store's own writes, because both members are held on carry. Main serves both as the same single store calls.
- Registries: Rule409 C1_CARRY_ALLOWED, postgres-engine-sql-cases.ts out-of-scope:c1-fence-row-trust, goldens (exports runtime/types, rls-scope-inventory, sql-text _classification), coverage.ts c1_carry_fence_row_trust.
- `git merge-tree bbd84298c9 3014436d18`: the same 110 conflict lines as 5b5c5174bc. There is no new conflict.
- Gates on bbd84298c9 (tree b709a9586a), /var/tmp/c1/d/final/: all rc=0. Census 2808/5 (the known 5). +2 Rust page-purge cases run separately: 2/0. Rule409 absence 2/0, reachable pg17 2/0, pg16 2/0.

### Row 1 addendum (EMBER-c1-154)
- owner-ipc/confirming-reads.ts:287: bbd84298c9 adds 'listFenceRowTrust' to OWNER_IPC_LOCAL_ONLY_READS. This file is one of the 25 carry + journal conflict files. The hand merge must keep the entry.
- Carry keeps it local-only, which matches main. Main lists it in owner-ipc/typed-member-classes.ts:116 (OWNER_IPC_TYPED_READS), and main's OWNER_IPC_LOCAL_ONLY_READS spreads OWNER_IPC_TYPED_READS. So on both, the member is a forwarded read (a rerun cannot repeat a write) that a remote owner-IPC caller may not send (fail-closed; only routes.ts OWNER_IPC_REMOTE_READS reach remote callers). At the main merge, take main's typed-member-classes.ts home and drop the inline carry entry.
- Row1b (689c14564d) privacy line for Garry's C1 privacy list: "Rust content-flag, unverified-extraction and adjacency-boost reads under a member caller apply the caller page policy (callerReaders), as main does, instead of refusing; hybrid search no longer silently drops content-flag warnings, the unverified-stub quarantine or adjacency boosts on Rust MCP."

## Row 2b (accepted by EMBER-c1-154, after row 2)
- Recall with a query on Rust ranks facts by relevance and reports facts_degraded, as PGLite does. Carry ops/facts.ts:438 still gates question ranking on `!lacksRawSql(ctx.engine)`; main ops/facts.ts:436 has no such gate. Red test first. DECISION past ~120 source lines or if rust/ is needed.

## Part 8 / master merge must-do (journal handler relay, ~12:00 AM PST Dec 15)
- (a) Master is now 9646263d7e. It carries https://github.com/garrytan/gbrain/pull/11493 (fd183a15de), which rewrote the SQL in carry's part of facts/withdrawal.ts (about :205-250; +32/-22 in that file). Master + journal now conflict there. At the next master merge, carry's members must carry the SQL from https://github.com/garrytan/gbrain/pull/11493.
- (b) Carry + journal a0b3f66058 conflict in 25 files, including owner-ipc/confirming-reads.ts. These need hand merges for the merged-tree census run.
  - Checked at carry bbd84298c9 with `git merge-tree --write-tree --name-only HEAD a0b3f66058`: 27 files (25 at 5b5c5174bc). Row1b 689c14564d adds store-members/link-queries.ts and store-members/page-ops.ts.
  - Resolve both by taking journal's side. Journal already serves getAdjacencyBoosts with CALLER_RECORD (`{ callerReaders: true, callerRecord: true }`) and page-ops readScope with `{ callerReaders: true }`, a superset of row1b. Local scratch S5 5a1ec6bc5d resolves them this way.

## Row 2 merge note (readEntityCardRows; EMBER-c1-155 a; pushed 8efa93f051, tree 436cd8df12)
- Commits: red dd1064b710 (0/6 on 4 arms), fix 6c7bf38eac, fail-closed fix e1872499e4, m2 case 86af909b41, allowance 896da3eb51, fact-id mask f9615f48b5, registries 5292fd53bc, baselines 8efa93f051. m2/m8 cases 1841f15968.
- New carry-owned files, byte copies of main 31dafce26a:
  - src/core/engine-sql/c1-entity-card-rows.ts:11-50 = main engine-sql/entity-reads.ts:290-329 (diff rc=0).
  - src/core/rust-engine/store-members/c1-entity-card-rows.ts = main store-members/cli-entities.ts:139-146, plus the async carry storePagePolicy(brain, ...) and `await refuseUnmodelledLineage(brain, 'readEntityCardRows', ...)` (the accepted row 4 difference).
  - src/core/engine-members/c1-entity-card-rows.ts (C1EntityCardRowsMembers).
  - At the part 8 / main merge, delete these three files and take main's homes (entity-reads.ts, cli-entities.ts). Keep the carry lineage refusal.
- entity-card.ts: name and hydrate arms call engine.readEntityCardRows; main's failOpen + rethrowCapabilityMissing ported (11 .catch sites, 2 catch blocks; extracted catch handlers diff main rc=0). Auto-merges clean with part 8 3014436d18.
- Wiring: engine.ts, pglite/postgres facade-members, member-access.ts, members.ts 'pages', owner-ipc/routes.ts, store-members/index.ts (S6 conflict: keep both spreads).
- Baselines: silent-read-catches entity-card rows lowered (assembleCard capability_refusal_swallowed 1, promise_catch_empty 1); page-body row moved to engine-sql/c1-entity-card-rows.ts ENTITY_CARD_COLUMNS_SQL (main's row text). Not on any Rule409 list (it is not a historical name).
- Allowances left (c1-carry-entity-card-rows.test.ts RUST_RAW_SQL_REFUSAL_ALLOWED): all four verb cases (entity cli/mcp, context_pack cli/mcp), Rust arm only, engine_capability_missing raw_sql/executeRaw only. Each 2c row removes the cases it turns green; none after 2c-2.
- m2 (EMBER-c1-155): equivalent mutant accepted; the case now pins idx_facts_fence_key itself: placeRelinkedFact onto a held row (live row 1, expired row 4) fails 23505 (SQL) / constraint_violation (Rust), message names the index. Drop-index mutant killed (pglite 8/1). m8 killed 8/1.
- Merge-tree: part 8 3014436d18 adds no conflict (name-only output +1 line: "Auto-merging src/core/verbs/entity-card.ts"); journal a0b3f66058 same 27 files.
- Scratch S6 = local vorflux/c1-r6-scratch a8385535f5 (tree 8076608a2b) = S5 5a1ec6bc5d + carry 8efa93f051. Not pushed.
- Known unrelated: test/rust-cli-parity.serial.test.ts whoami 8 fails (embedding fix argv on Rust) also fail at bbd84298c9.

## Next rows (EMBER-c1-155 b): 2c-1 card reads (~163), 2c-3 name variants (~188), 2c-4 coverage (~75), 2c-2 referrers (~375), then 2b.

## Row 2c-1 merge note (card reads; EMBER-c1-156/157/159; carry 7035e0d451, tree bccef56fde; pushed FF from 34ff9e20dd, accepted EMBER-c1-159)
- Commits on 34ff9e20dd: red a8093b820a (pglite 1/8, each `engine.<member> is not a function`), fix bb0b4fecf9, registries 74d891a58b, test 7035e0d451 (fact-id pairing check; coverage.tsv listFactsByEntity 37 -> 38).
- New carry-owned files (byte copies of main 31dafce26a; delete at the part 8 / main merge and take main's homes):
  - src/core/engine-sql/c1-entity-card-reads.ts:15-66 = main engine-sql/link-reads.ts:217-268 (countInboundLinks, EntityInboundEdgeRow, readEntityInboundEdges); :68-93 = main facts-cycle.ts:310-335 (EntityFactCountOpts, countWorldFacts). diff: 0 changed lines.
  - src/core/rust-engine/store-members/c1-entity-card-reads.ts: main store-members/link-queries.ts:542-559, facts-cycle.ts:80-91 and alias-fanout-reads.ts:50-62 (readEntityAliasRows, identical). Difference: carry's async storePagePolicy/storePrivacyPolicy(brain, ...) + `await refuseUnmodelledLineage(brain, member, policy)` (as readEntityCardRows), and countWorldFacts wraps Number().
  - src/core/engine-members/c1-entity-card-reads.ts (C1EntityCardReadsMembers); test/engine-parity/fact-callers.ts (byte copy).
- entity-card.ts: assembleCard and readAka now equal main except factEntitySlugs `title: row.title` (left out on purpose). Open loops call readEntityOpenLoops; aka calls readEntityAliasRows (members.ts: raw_sql -> pages; coverage.tsv refuses:raw_sql -> serves).
- Wiring: engine.ts, pglite/postgres facade-members (link reads on the unscoped executor, as row 2), member-access READ_MEMBERS, members.ts, owner-ipc routes.ts OWNER_IPC_REMOTE_READS (3 members). readEntityAliasRows stays local-only (confirming-reads.ts:333), so an owner-IPC remote card can still refuse on aliases.
- Baselines: silent-read-catches assembleCard capability_refusal_swallowed row deleted (main has none).
- Merge-tree vs part 8 3014436d18: same 112 lines as 8efa93f051 (no new conflicted file). Shared with part 8 since dfa5fca286: status.md, digests, coverage.tsv, postgres facade-members (already conflicts, as row 2), store-members/index.ts (keep both spreads), entity-card.ts (auto-merges). Journal a0b3f66058: 27 files, unchanged set.
- Scratch S7 = local vorflux/c1-r6-scratch 93717e39a6 (tree e2049da6f7), parents S6 a8385535f5 + carry 74d891a58b. index.ts resolved by keeping both spreads; generated files regenerated. Not pushed.
- Allowances left (c1-carry-entity-card-rows.test.ts): all four verb cases. On Rust the card still reaches raw sites in entity-variants (2c-3), mentions/coverage (2c-4) and mentions/referrers (2c-2). The allowed cases' 'unknown' and 'private' sub-calls are still not compared on Rust; they are compared again when byName/bySlug serve.


### Row 2c-1 addendum (EMBER-c1-157)
- Swap mutant (/var/tmp/c1/r2e/mut/swap.sh, diff swap-<tag>.diff): swaps the ids of the first two card recent_facts. Before 7035e0d451 it SURVIVED on pglite 7/0 and pg17 7/0, because the PGLite reference takes the same mutant. 7035e0d451 adds an absolute check to the entity case: each card fact id must name its own row from listFactsByEntity. After: KILLED, pglite 5/2, pg17 5/2.
- OWED (2c-2): when the last allowance in c1-carry-entity-card-rows.test.ts goes, rerun swap.sh on the Rust arm in that file and show it killed. The 2c-1 members return counts and edges, not fact ids; the nearest ordering mutant there (edges reversed) was killed on Rust 7/2.
- Moved-line proof (/var/tmp/c1/r2e/moved-proof.txt; `git diff 34ff9e20dd 74d891a58b -- src/core/verbs/entity-card.ts`, each removed line trimmed and matched against engine-sql/c1-entity-card-reads.ts at HEAD and main 31dafce26a engine-sql/{link-reads.ts:217-268, facts-cycle.ts:310-335, open-loops.ts, alias-fanout-reads.ts}): 17 of the 56 removed lines appear with 0 changed characters (8 SQL text lines, 4 row-type fields, 5 brackets). The other SQL lines moved with main's own rewrites ($N -> ${param} in sqlFragment, trustedSql() wraps, `ORDER BY ..., id DESC` in open loops, alias read as ANY(slugs)). 47 of the 56 are the same lines main removed from entity-card.ts in 46d917ce33, 4822fe992b, 66b352bf54 and db0ded5b03. Strict net = 191 - 17 = +174.
- factEntitySlugs title: main passes `title: row.title` (d740c16108) to skip one page read. Carry's siblings.ts factEntitySlugs reads the title with engine.getPage when it is absent, which gives the same live title. Left out because it is not a raw-SQL site; no 2c row adds it; it arrives with the main merge. Output: the same on pglite, pg17 and pg16 with and without it (memory-sibling-facts 6/0, card rows 7/0, card reads 9/0 each way; diff /var/tmp/c1/r2e/title.diff). It can differ only if getPage throws: then carry's catch drops the sibling slugs from the facts read.
- Named fail-closed limits on owner IPC (beside listFenceRowTrust): readEntityAliasRows stays local-only (owner-ipc/confirming-reads.ts:333), so an owner-IPC remote card can still refuse on aliases.
- Journal addon: the "64 rustc errors" were my build setup. The target dir was shared with the p8 build, so cargo reused p8's gbrain-store; the stale addon was byte-identical to p8's. Rebuilt with its own target dir: `cargo build --release -p gbrain-napi --target x86_64-unknown-linux-gnu --target-dir /var/tmp/c1/target-who-journal` in wt-who-journal/rust at c3ea888b54, rustc 1.100.0 (0ef1bc386 2026-11-09), cargo 1.100.0 (3acc79c0c 2026-11-05): rc=0, compiled gbrain-store and gbrain-napi (addon-who-journal2.node). Journal code is clean.

### Merge must-do: key_registry (EMBER-c1-159)
- `cargo test -p gbrain-store --test key_registry` on carry 7035e0d451 (own target dir): rc=101, 1 passed / 1 failed. `the_scan_sees_the_kinds_it_exists_to_tell_apart` FAILED at crates/gbrain-store/tests/key_registry.rs:200:13, "the scan found no declaration of keys::FACT 0x12". Log /var/tmp/c1/r2e/key-registry-703.log.
- Cause: `mod single_snapshot_tests;` at facts.rs:117, added by cb7f780e47 (part 8, 2026-12-12) only; carry did not add it. Not fixed on carry. At the merge, key_registry must be green on the merged-tree census.
- Accepted EMBER-c1-160: one expected failure, inherited from part 8 cb7f780e47; stays a merge must-do.

### Merge must-do: journal conflict list (EMBER-c1-160)
- `git merge-tree --write-tree --name-only <carry> a0b3f66058` gives 28 conflicted files at f20b460244 (27 at 7035e0d451). The new one, test/fixtures/goldens/rls-scope-inventory.json, is generated: regenerate it (`GBRAIN_TEST_UPDATE_GOLDENS=1 env -u DATABASE_URL -u GBRAIN_DATABASE_URL bun test test/postgres-rls-scope-inventory.test.ts`), do not hand-merge it.

### Row 2c-3 (name variants; 0400a98621 red, 4078bf16e0 fix, c22d4951bf registries, f20b460244 test; accepted by EMBER-c1-161; carry pushed FF to f20b460244; review branch deleted)
- Recount owed (EMBER-c1-161): 190 of 256 non-blank added lines match 31dafce26a, 66 rest (/var/tmp/c1/r2e/bytecopy.py), not 215.

### Row 2c-4 (mention coverage; edae7debd6 red, 33b5a2bfd0 fix, e143857789 registries, 699612e314 doc trim; accepted by EMBER-c1-163; carry FF to 699612e314; review branch deleted)
- Byte copy of main test/engine-parity/mention-coverage-private.test.ts. Cap ~396, tol 436 (EMBER-c1-162): src +429 / -133, bytecopy 333 of 398 non-blank match main 31dafce26a.
- Byte copies of main (delete at the merge, take main's homes): engine-sql/c1-mention-coverage.ts = main entity-reads.ts:36-179; engine-members/c1-mention-coverage.ts = main read-statements.ts:165-190; store-members/c1-mention-coverage.ts = main cli-entities.ts:18-64 (local pagePolicy); engine-sql/mention-pass.ts gains main 25-51 and 69-86 (writeMentionIndexStatus, MENTION_COUNT_MARGIN_SECONDS); coverage.ts = main's.
- Allowance: case 5 on Rust is a typed refusal at backlinks-paged.ts:56 until 2c-2. Mutant m5 (status margin 0) survives; only main's e2e mentions-coverage-count-gap.test.ts sees it.
- Census on 699612e314 (tree 7ed923825b): 2808 / 5 known / 53 / 47; Rule409 2/0 x3; page-purge Rust 2/0.
- Byte copies of main 31dafce26a (delete at the merge, take main's homes): engine-sql/c1-name-variants.ts = main entity-reads.ts:371-466 minus the card block; listNameVariantCardCandidates (main :427-447) lives in engine-sql/c1-entity-card-rows.ts beside ENTITY_CARD_COLUMNS_SQL (check:engine-sql-dynamic refuses an imported constant). verbs/entity-variants.ts = main's, import split.
- Allowances left (c1-carry-name-variants.test.ts, Rust arm only): VARIANT_CASE and RETIRED_CASE (reach mentions/referrers.ts readTargetReferences:466, row 2c-2), RANK_CASE (reaches mentions/stale.ts previewMentionPass:25 and mentions/pass.ts countIndexDuePages:139, mention-pass reads outside every 2c row). Each refusal is checked as engine_capability_missing / raw_sql / executeRaw. card-rows: all four remain.

### Count-gap tests (EMBER-c1-163 b; a38fef30b0 on carry FF)
- Main's test/mentions-coverage-count-gap.test.ts, test/e2e/mentions-coverage-count-gap.test.ts, test/helpers/mention-count-gap.ts, byte-equal. PGLite/pg17/pg16 13/0. m5 killed (10/3 PGLite and pg17). Same commit fixed the 2c-4 test header.
- Census on a38fef30b0 (tree 076d97505d): 2808 / 5 known / 53 / 47. The census is the CI enumeration set and does not list these files; run them by hand.

### Row 2c-2 (referrers; EMBER-c1-163 a: listReferrerTargetSources must be in)
- Re-dry-count ~605 gross, over 551. report34 proposes 2c-2a (listReferrerTargetSources, readReferrerTypes, countReferrerRows, readReferrerRows, readReferrerPageDetails, readReferrerGroupRows; cap ~375) then 2c-2b (readReferrerTargetCounts, readReferrerRecordCandidates, readReferrerRecordPages, listRecordMetadataRows; cap ~230). Waits for EMBER-c1-164.
- Then row 2c-5: site 1 entity-facts.ts:54 first (readEntityNewestFacts + main's rethrowCapabilityRefusal catch), then sites 2/6/7. Journal owns sites 4 and 5.

- EMBER-c1-164: split approved. 2c-2a get_backlinks reads (cap ~375, tol ~413); 2c-2b card record reads (cap ~230, tol ~253) with case 5 Rust compare, VARIANT/RETIRED allowances and the swap.sh Rust rerun. Site 1 goes first. New cap unit: gross added src (generated excluded) + strict net; 10% tolerance only for bytecopy overage.

### Site 1 (entity-facts.ts:54; review branch vorflux/c1-carry-s1-review = 63be3830d3, tree 9ad97f2851; CHECKPOINT report35, awaiting EMBER-c1-165)
- 10e1d8ed4c red test (test/engine-parity/c1-carry-entity-saved-facts.test.ts), f082bb34ac fix, f3af597534 private-page case, 63be3830d3 postgres-unit-arms.txt sort fix (check:postgres-lanes was rc=1).
- entity-facts.ts byte-equal to main; Rust store member readEntityNewestFacts ported from main (grant refusal, remote policy, worldOnly, minTrust) plus the carry's refuseUnmodelledLineage. src +26/-22, net +4; bytecopy 20 of 25 match.
- Red: PGLite 1/3, pg17 1/3, Rust 0/4. Green 4/0 on all arms (Rust 2 equal, 1 refusal by name). Mutants m1-m6 killed. Logs /var/tmp/c1/r28/.
- Census on 63be3830d3: 2808 / 5 known / 53 / 47; page-purge Rust 2/0. final.sh now runs check:postgres-lanes and the new parity file.
- CI audit: 7 carry unit files with Rust cases run in no addon lane (doctor-check-vocabulary, fresh-rust-capabilities, fresh-rust-doctor, fresh-rust-mcp-lineage, fresh-rust-put-page-guard, refused-write-leaves-no-writer, serve-vector-refusal). Ask b proposes lanes in rust-addon-required.yml.
- After a = YES: push 63be3830d3 FF to vorflux/c1-carry, delete the review branch, then 2c-2a.

## whoami (rust-cli-parity.serial, 8 cases) - not carry's
- Cause: src/core/readiness.ts:205 RUST_EMBEDDING_UPGRADE_UNAVAILABLE / rustEnablement() from 04a27c56ab (shared base of carry, part 8 and journal; not on master). Rust gives consent [] and requires_exclusive false; PGLite gives the init --force argv.
- carry 74d891a58b: 0/8 (readiness.ts blob 80aebc9756, last commit dd05a26921). journal c3ea888b54: same blob (its addon builds cleanly with its own target dir; see the 2c-1 addendum).
- part 8 3014436d18: 8/0 (blob c2054c4a17, 270b0802af removed it). master ad5a50d13a: 8/0 (same blob, e36cf723f5).
- Action: none on carry. At the part 8 merge, take part 8's readiness.ts; the 8 cases then pass. Part 8 owner: no action needed beyond keeping 270b0802af.
