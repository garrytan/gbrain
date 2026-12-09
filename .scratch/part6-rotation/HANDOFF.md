# Part 6 rotation handoff — December 9, 2026, 1:38 AM PST

TL;DR: DONE-for-rotation, NOT READY-for-review. Typed rename and usage APIs are saved. Rebuild the relayed stack next.
We learned the old trial is blocked by one owner API and stale member names. You should use the exact relayed stack.

## Binding instructions
- Ember delegates all labeled rulings below; do not attribute them to Garry.
- Scope is approved. Do not replan or ask duplicate approval.
- Standing rules from Garry Tan for ALL Vorflux work (sessions, subagents, children, worker bots).
- Before any work, read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full and follow it.
- Pass the preceding standing-rules paragraph to every worker.
- No PR, GitHub comment, CI dispatch, auto-merge, remote master merge, rebase, force, amend, or stash.
- Plain backup commits/pushes and plain --no-ff local merges are authorized. Network Git uses timeout 60.
- Never push Part5/5b ancestry into vorflux/part6a-cut.
- Keep all555 inherited native definitions. No native binding files changed in the cut.
- Do not regenerate SQL goldens, widen census exclusions, or edit RLS guards/snapshots beyond five previously authorized A2 edits.
- Part5b517 gaps are a separate triage. Do not fix them here.
- Preserve old local trial074b9fea8850f7c8aeb846e9f45ccd6109731a8f unchanged; never push it.

## Saved heads (backup file commit follows the cut implementation head)
- vorflux/part6a-cut implementation14117aa016fbdeda0a753baf55a47e23dad747e9, master427f5 included, noPart5.
- vorflux/part6a-on-part5-trial f7d76bc0d023cbee59716450bf025d9a103acc29; OLD51fe stack, not refreshed.
- vorflux/part6-6a-proof-wip6bfc16e1b5c2751a5704cae4c324f009279218c6.
- vorflux/part6-stack-wip383319cfb4a196590b48374d4671f8d6bd0ccdcf.
- vorflux/part6-master-cut-1a45894d9934de29718b821db5e799c8a5d51d526.
- vorflux/part6-stop4-backupd24b9b6db2b8f22fbda85f3172bebaf7c0abe699.
- proof-wip and master-cut-1 have unfinished working-tree edits archived as binary patches here, with untracked source inputs.
- These historical patches are NOT accepted6a source. Read before applying; no reset/stash is needed.

## Rulings
- EMBER-part6-6a-prereqs: five producers moved into6a; test-only persistence fixture counts as tests.
- Producers: writeManualLinkTransitions, writeLinkRelationshipState, advanceSourceCommit, readDoctorSources, recordHeldGenerationRow.
- EMBER-part6-missing-three-owner: readChatUsage moves from5b-07 into6a; renameSource moves from5b-13 into6a.
- Remove these two rows from their5b slices; do not implement bumpPageRetrievals yourself.
- Each transferred API must stay below about500 own source lines, otherwise send DECISION.
- EMBER-part6-usage-tie-order: decision10874=A conditional on no baseline tie-order contract.
- Condition checked: baseline214fe get_usage SQL orders ONLY by sum(cost_usd) DESC NULLS LAST.
- Existing populated chat-usage tests locate model/phase by name, not positional tie order; spend-controls specifies no tie order.
- PostgreSQL explicitly leaves fully equal ORDER BY expressions implementation-dependent: https://www.postgresql.org/docs/current/sql-select.html
- Native read_chat_usage already sorts equal costs by model, then phase, bytewise/null first. TS SQL now matches with COLLATE C.
- Baseline tied insertion order was observed, not a promise. No documented/tested stable tie contract found in the audited usage surface.
- PR body must say: "equal-cost usage rows now sort by model, then phase".
- Non-tied baseline/current JSON files here compare byte-identically,904bytes. Operation parity also matches all three engines.
- EMBER-part6-stack-bump: start refreshed trial at54a7a72451f683fd828a0ec0196ddaa0eededb93 (Part5).
- Plain-mergeeba73857b3fd7631ba0a6aa679a8cc6b60c4e391 (5b-C1a bumpPageRetrievals only), THEN merge newest6a-cut.
- That relay is fetched/verified but NOT yet composed. Old trial contains51fe and must not be called refreshed.
- Part554a7 removes16 stale member names; member-access should pass4/0. Name any remaining failure's6/5b owner.
- 5b-C1a changes rule409→408. Its relay says page-retrievals2/2 on3arms; not independently rerun here.
- Master427f5b2504e7c12a0ff6f9db759f4d315a5ad960 merged plainly into cut at14117; no-undo PASS0/2.
- Master serde cargo-deny red is inherited; do not fix it in6a.
- EMBER-rotate-parts689: rotation is due now. No READY, Gemini, /ship, or PR before all required gates pass at ONE pushed head.

## Prerequisites (one authoritative table)
See prerequisites.tsv: member, file, owner, present_at_54a7a72451, action.
Includes all previously unresolved direct/fixture prerequisites and remote access_control.
Full historical153-row audit is6a-all-prerequisites.tsv; it cites51fe and must not be mislabeled as54a7 evidence.
54a7 adds only stale-name fixes, no new APIs. InsertOAuth/access-member/tombstone are present; bump/readUsage/rename absent there.
access_control remote MCP on Rust is assigned6b, not6a. Fresh-init C1 remains blocked by fail-closed refusal.
Target for6b access-control proof: December10,2026,11:59PM PST, an estimate, not an approved release promise.
Do NOT remove the dispatch refusal or advertise access_control until scoped/private/owner/folder enforcement tests pass.

## Evidence and losses
- rename commit188dfb338f:19 source additions/3removals before receiver-safe facade relocation.
- Populated independent pre-expansion baseline: renameSource/advanceSourceCommit/readDoctorSources ×3engines =9expected failures.
- Same probes on expanded cut =9pass. Rename source+realPG/Rust lock suites =20pass/0fail/291assertions.
- Source suite includes byte-exact runSources rename output and source identity/page/config preservation.
- Usage helper+operation+tie parity on cut =3pass/0fail/33assertions, Rust3equal. Raw operation non-tie output904bytes identical.
- Populated readChatUsage baseline independently fails all3engines; log and runner preserved.
- Chat usage suite22/0 includes realPGLite typed-refusal propagation; no fake raw-SQL engine.
- Old trial both APIs before final output tests:39pass/1fail/612assertions across9files; only bumpPageRetrievals missing.
- Old trial compiler: missing bumpPageRetrievals plus5duplicate classification keys. The5duplicates were removed after that run.
- Cut compiler remains red on Part5-only OAuth/access-member/tombstone and bumpPageRetrievals. This is expected on master-only cut.
- Cut RLS+census+coverage32/0 after47method descriptor relocation; old trial32/0 too. New usage facades preserve guards unchanged.
- Exact OLD-trial addon built4m19s; SHA25684c385fadd47a4ae6776650f06a7832fc9c90c717a3fec31057d9422ec4cbbee.
- This binary is NOT evidence for the refreshed54a7+eba+6a stack. Rebuild after composing that exact stack.
- Final cut source3043added/42removed,62files; tests1589added/10removed. Base=current master427f5,zeroPart5 inheritance.
- Old-trial own2797added/237removed,63sourcefiles relative51fe; tests1588/14. Zero move credit claimed.
- Inherited51fe rawsource15652/731. Do not reuse these as54a7+eba inherited counts; recount fresh stack separately.
- 2334 own lines is stale pre-expansion. Current counts stay below~15K; count script is included.
- Native binding tree unchanged versus master. Do not replace this evidence with an invented555 counter.
- Initial faulty trial composition0/28 and later26/2 were corrected; retain logs honestly, not final-green claims.

## Pins, gaps, review
- listCatalogForeignKeys remains exact engine_capability_missing/raw_sql with ownerpart6.
- Expiry2026-12-22T07:59:59Z =December21,2026,11:59:59PM PST. Redate once known landing requires it.
- Rust freshness stored fields fixed; native doctor-source test3/0; .000000Z oracle corrected.
- backfillSearchVectors now returns populated target count and ticks; no resumed-checkpoint/concurrency proof claimed.
- OAuth baseline PGLite permits missing source while Postgres rejects23503; inherited baseline difference, not new parity equality.
- Doctor stale SQL assertion corrected only in broad WIP; production trust SQL unchanged; not required in cut.
- Gemini carbon+neon on hold until one pushed head has fullTS,census,all3engineparity,RLS,coverage,no-undo.
- Then Ember starts pair. Real gstack/ship follows pair; no real ship or PR claimed yet.
- gstack install previously missing at default path; source checkout exists. Verify tools before claiming workflow receipts.
- Brain recall/doctor currently unavailable due missing@gskills/core in installed checkout; no brain locks repaired.

## Portable setup and next step
1. Clone/fetch full history and six named backup branches. Read this pushed bundle before local scripts.
2. bun1.4.5,Node24,Rust1.100 were used. SetTMPDIR=/var/tmp. Each worktree needs bun install.
3. Create NEW scratch trial branch at54a7; plain mergeeba then newest cut. Keep old trial head reachable.
4. Compose conflicts narrowly. Existing trial scripts here are HISTORICAL; paths hard-coded and reruns can duplicate entries.
5. Ensure trial coverage families/TSV and Postgres lane rows retain BOTH inheritedPart5 and6a entries.
6. Keep Postgres class inventory unchanged via receiver-safe descriptor facade, preserving this and branded executors.
7. Safe testPostgres17: host127.0.0.1,port5499,ubuntu,gbrain_test,en_US.utf8; NEW machine must initialize disposable instance.
8. DATABASE_URL=postgresql://ubuntu@127.0.0.1:5499/gbrain_test; never use production credentials or corpus.
9. RunTMPDIR=/var/tmp bun run rust:build on refreshed trial; exact localbinary rust/target/addon/gbrain_engine.linux-x64-glibc.node.
10. Read run-gates.sh,then run it from clean trial. It serializesTS,guards,parity,no-undo; preserve logs and exit codes.
11. Count source: python3 .scratch/part6-rotation/count-6a-source.py <accepted54a7+eba-stack-head> <trial-head>.
12. Count inheritance separately from current master to accepted stack. No fabricated relocation credit.
13. Recheck no-undo after every required master merge. Never push a merged stack into part6a-cut.
14. Update prerequisite table and report all losses. NoREADY until exact pushed final head passes all gates.
15. Continue6b remote access_control proof afterward; do not bypass dispatch refusal to green fresh-init C1.

## Preservation
This bundle contains the exact count/no-undo runners, selected composition tools, tests, evidence, ownership ledgers, and PR draft.
Uncommitted old worktree changes are archived as patches/untracked inputs; do not apply wholesale to6a.
No private corpus, credentials, node_modules, database files, or native binaries are included.
No additional cloud VMs were created.0VMs left means this existing sandbox/localPostgres only, not a resource shortage.
https://github.com/garrytan/gbrain/tree/vorflux/part6a-cut/.scratch/part6-rotation
