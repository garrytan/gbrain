# HANDOFF — C1 journal successor

TL;DR: Continue from accepted `ba2135ca4cf71c49c1dab60b5ccaf51303a2e771`. Implement nothing on this handoff branch.
We learned that all 66 registry files exit 0 at that pin. You should implement the separately approved take-delete-1 as its own commit.

## Ownership and hard stops

Parent Ember session `c4b7c015-a748-406a-89a1-292a3dbc69b9`; this predecessor `8d991545-5171-42fd-8964-9aa5863081b8`.
Report to the parent through `session parent-message`; never merge, no Slack, no direct Minder message.
Read `/memory/knowledge/garry-tan/when-working-for-garry-tan.md` fully before work. Pass that standing-rule paragraph to every subagent/child.
The existing approved lane brief is `/code/.uploaded_artifacts/13680.md`; initial handoff `/code/.uploaded_artifacts/13681.md`. No `/code/.plans` exists. Do not re-plan already approved scope.
No new Rust crate or NAPI edits, no resolve.ts, no master merge, no baseline or ceiling increase without a measured DECISION.
No JOURNAL_MEMBER_STATEMENTS, comparator, write-capture or sampler edits. Never reclassify existing master shadow members.
No new PR while real Rust put_pages still fails loudly. Eventual ship uses real gstack /ship; no SHIP_RECEIPT exists for this unfinished lane.
This predecessor must not implement take-delete-1 and must push nothing more to vorflux/c1-journal.

## Published branches and pins

- `vorflux/c1-journal`: `ba2135ca4cf71c49c1dab60b5ccaf51303a2e771`, accepted. No PR for this branch.
- `vorflux/reservation-sweep-order`: `ef406d7a3e8f1f63f8bc5fb7f52a7123df7af331`, frozen PR https://github.com/garrytan/gbrain/pull/11589
- `vorflux/c1-journal-handoff-20261213`: short-lived evidence branch, one handoff-only commit on ba2135ca4c. Its exact SHA is in the delivery message (a commit cannot contain its own SHA).
No other vorflux branches were pushed in this continuation. Local debug branches below are not deliverables.

## Accepted linear commit chain

16fb0858d4328cd428485413d089ace084665d05 Keep remote write checks from hiding engine failures
842fd2624082a07ea9f34ed91c84330eff530fcc Read write-receipt access grants through typed engine reads
ba438652f281c4e61b3a0afca27aadd5d669fdb8 Write receipts read public effect states on every engine
e1a802b184360ce1d20653375e0c9be5bff8c563 Automatic links read endpoint revisions on every engine
252ea5add30526fdb271c69ba581ed87329d0042 Automatic links follow live page aliases on every engine
5a3520754cac300c6eb05ee57eedb8248b1bbc4d Remote page writes check stored body size on every engine
891a1b2cfad142e5113edd81678f03d5596bb03a Page writes read fact-fence candidates on every engine
956fd86ab942c2177ea006875d6593126011560f Page writes read protected fence facts on every engine
874a9cbdc0abdb91cbbd6eb84eb598bcbd82c08f Remove the obsolete alias capability swallow baseline
5abc36232b6d1c5b9e38ad0b52440c76a9b1860d Verify alias capability refusals stay visible on every engine
81a177475f6660d4d87b7fdba0993c5059b8d24e Page writes delete canonical timeline rows on every engine
61068e66e444ede56f57ef298e9b0ba02cd137b7 Page writes refresh canonical timeline details on every engine
ba2135ca4cf71c49c1dab60b5ccaf51303a2e771 Page publication checks take collisions inside the Rust transaction

All commits through ba2135ca4c are accepted by Ember. Do not rewrite history.

## Exact current state and named limits

Census at ba2135ca4c: 7 sites, saved in evidence/tick1-rust.json:
- executeRaw page-body/projection.ts:235 (4 calls)
- executeRawDirect persistence/journal.ts:873 (2 calls)
- executeRaw persistence/forget-prepare.ts:111
- executeRaw persistence/journal.ts:1224
- executeRaw persistence/worktree-refresh.ts:1243
- executeRaw persistence/memory-proposals.ts:193
- executeRaw page-state/transactions.ts:475; SQL DELETE FROM takes, caller canonical-projections.ts:782.
Real MCP put_page terminal failed engine_capability_missing; body absent, links absent, effects[]. put_pages terminal failed, committed0. This is not settlement.
Source-only B1 +754/-319 against verified base8877b8dddf0650193c76b1f54be6f49ec4ec566d. Generated plugin separately +278/-278. Handoff files are NOT product B1; exclude internal/handoffs when measuring subsequent product changes.
Command: git diff --numstat 8877b8dddf -- . ':!test' ':!**/tests/**' ':!**/*.generated.ts' ':!internal/docs/designs/rust-engine/status.md' ':!plugins/gbrain-context-engine/index.js' ':!internal/handoffs'

Only the transaction collision read uses tx.matchTakeRows. Pre-transaction parsed-takes update stays raw; existing-page Rust update still refuses there. Raw canonical count stays14, not13, because the same executeRaw site remains. One TAKE_COLLISIONS_SQL lives in engine-sql/takes.ts; canonical module re-exports for import-reads and master sync test.
No last_sql change on transaction path; preparation path unchanged raw. If later converted, typed last_sql label/hold line would replace text with matchTakeRows under master's existing typed contract.
`test/engine-parity/c1-take-match-deadline.test.ts` is test.todo naming #11727. Real evidence: expired raw/typed both PreparationDeadlineError/preparation_deadline; early real 55P03 raw maps preparation_deadline but typed returns PostgresError55P03 and no diagnosis. Never fix bounded-reads here or assert this defect as correct. Issue https://github.com/garrytan/gbrain/issues/11727
Master pipeline order stays [factFields,checkTakes,dropTakes,clearChangedResolutions]; checkTakes is first actual statement for the fresh empty page, not first array slot.
refreshCanonicalTimelineDetails native resolves null; adapter validates within storeCall: null -> [], any other value throws existing store_corrupt -> rust_store_unreadable, naming member. {} regression fails before/passes after.
Postgres original tx.executeRaw checks throwIfRequestAborted before send; whenNotAborted matches. Abort item closed; no named difference.

## Required named PR notes

- receipt access checks read OAuth clients, access tokens and local writer grants through typed engine reads; denials unchanged on all engines
- the Rust capability report now lists readStoredBodyBytes as served
- Same-day named-person access review remains required on eventual receipt-authorization PR.
- readRequestEffects READ_MEMBERS correction owed since ba438652f2: Rust no longer waits behind an open write transaction; reads committed snapshot when unbound. No caller-access change. Native effect-worker -> journal.rs read_request_effect_states -> Store::read, no Store::write/begin_write/transaction mutation.
- Explicit WRITE_MEMBERS and confirming-read advice entries for deleteCanonicalTimelineRows/refreshCanonicalTimelineDetails owed by81a177475f/61068e66e4; those heads left registry tests red. No history rewrite.
- Rust owner-IPC remote job/subagent now stops at local-only readStoredBodyBytes before a write is asked. Refusal names that member; message says “a remote caller's write is not sent”. Outcome unchanged: refused, nothing written. OWNER_IPC_REMOTE_READS unchanged. First-case master test update owed by5a3520754c; explicit old executeRaw SELECT denial keeps write-denial coverage, local job setConfig still reaches owner.
- Rust public recovering receipt proven at native return only; store has no recovery writer for a real stored recovering fixture. Not full settlement.

## Standing checkpoint gates and exact runners

Every checkpoint runs all66 registry files UNEDITED except explicitly approved lane-owned tests and the approved first-case remote-mark adjustment. Report per-file pass/fail, not only one aggregate.
Manifest: evidence/registry-files.json. Latest exact-head per-file results: evidence/registry-current-results.json and evidence/registry-final-summary.md. This records existing skips and the one todo, not fabricated coverage. 66 exit0, no red file.
Runner runners/run-registry.py hardcodes /code/garrytan/gbrain and writes /var/tmp/c1/registry-current. Copy to /var/tmp/c1 and run `python3 /var/tmp/c1/run-registry.py`; long-running, use background job and wait. It runs each file separately with a 150-second bound, real Postgres and native addon. Inspect every rc; the runner process exit0 alone is NOT all tests passed.
Added discovery files: rust-owner-ipc-codec, rust-owner-ipc-facts-remote, rust-owner-ipc-remote-scope (retain them). Find additional registry consumers with scoped rg for RUST_ENGINE_MEMBERS, OWNER_IPC_ROUTES/CONFIRMING_READS, UNMAPPED_WRITE_MEMBERS, TYPED_PREPARATION_READS, Object.keys(WRITE_MAP). Keep all c1-* parity files and add new lane tests.
Mandatory separate gate every checkpoint: `bun run check:silent-read-catches`. It previously was not run at largepage/factrows; false “all gates” claims were corrected. Approved obsolete liveSlugAliases pin removed874a9cbdc0; refusal mutant proof5abc36232b.
Also run typecheck; check:regen-all; check:engine-raw-sql-ratchet; check:engine-sql-ratchet; check:engine-kind-branches; check:module-size; check:function-size; `bun scripts/check-postgres-lane-coverage.ts`; `bun scripts/check-master-preserved.ts --head HEAD`; git diff --check.
All pass at ba2135ca4c. Sort additive test/postgres-unit-arms entry; don't overwrite manifest.

## Historical registry audit (clean detached worktrees, now removed)

66 manifest slots per pin; tests not yet created are absent, NOT passed. Results JSON per head is in evidence.
-16fb0858d4 chain base: no red.
-842fd26240:56 pass,0 red,10 absent.
-ba438652f2:56 pass, member-access red,9 absent.
-e1a802b184:57 pass, member-access red,8 absent.
-252ea5add3:58 pass, member-access red,7 absent.
-5a3520754c:58 pass, member-access+remote-mark-tools red,6 absent.
-891a1b2cfa:59 pass, same2 red,5 absent.
-956fd86ab9 /874a9cbdc0 /5abc36232b:60 pass, same2 red,4 absent.
-81a177475f:60 pass, member-access+remote-mark-tools+confirming-reads red,3 absent.
-61068e66e4:61 pass,same3 red,2 absent.
No other red file. First remote failure5a3520754c verified unedited at every accepted head; base and252ea5add3 pass. New earlier-refusal assertions fail on252ea5add3 because it asks executeRaw, not readStoredBodyBytes.

## Open findings / deferred work

1. runPersistenceEffects outer requireLegacyPart5Sql(engine,'hasRearmableTargets') effects.ts:954. Prior rule409 guard-removal approval withdrawn; limit0 actually clamps to1 at1004 and reaches loud listEffectRecoveries. No worker edit until explicit DECISION.
2. listEffectRecoveries remains loud native unmodeled_input, recovery worktree not modeled (effect_scans.rs153-168). Never return[].
3. resumeGatedMirrors raw scan segmented-mirror-gate.ts:89 swallowed by existing catch. Preserve/report, no edits yet.
4. Generic owner IPC refusal calls a local-only read a “write”. Predates lane, named wording follow-up only.
5. Master raw DELETE takes can fire owner_only_marks trigger but raw relation shadow invalidation only names takes. Named master shadow gap; preserve master's effect, no widen without new DECISION.
6. listTakeRowNums for plain SELECT row_num FROM takes at original :701/:706: separate DECISION later. Member in engine-sql/part7b-72.ts; Rust capability takes. Verify exact SQL, order, transaction path before reuse. Both raw sites unchanged.

## take-delete-1 ruling — VERBATIM

1. deleteCanonicalTakeRows(pageId,rowNums): Promise<unknown[]> over one exported DELETE_TAKE_ROWS_SQL in engine-sql/takes.ts; existing deleteTakeRows keeps using it unchanged. TS adapter uses existing brain.deleteTakeRows; strict null->[]; any other answer store_corrupt; errors loud. No rust/NAPI edit.
2. WRITE_MAP entry tables:['takes'] relation-only, to keep master's raw shadow effect byte-identical. Existing deleteTakeRows entry untouched. Named finding (not fixed here): on Postgres/PGLite the raw DELETE fires the BEFORE DELETE trigger gbrain_owner_only_row_deleted_trg, so it can write owner_only_marks; master's raw relation-level effect omits that table. Record it as a master shadow-effect gap; do not widen this entry without a new DECISION.
3. Cascade parity check. On Postgres/PGLite the takes children cascade by FK: synthesis_evidence (take_page_id,take_row_num), take_horizons, drift_decisions, take_domain_assignments; the embedding is a column on the row. Rust delete_take removes evidence, horizon, vector and marks owner_only. The three-arm differential must seed and compare after-state for every child each arm carries, plus owner_only_marks after an owner-only take delete. Rust shows no drift_decisions or take_domain_assignments in gbrain-store: confirm it; if absent, assert them on the two Postgres arms and name the Rust gap as a pre-existing limit, never skip silently.
4. No ceiling +1 is pre-approved. If one is needed, send a measured ask with the rationale and stop.
5. Red first: shadow followerEffect and writeFamily/tally equality raw vs new, empty and non-empty; stop if they differ. Held no-op branch makes no call. Pipeline order unchanged after checkTakes. Raw canonical 14->13 only after red/green/revert/mutant evidence. 66-file and silent-read gates on the final commit.

## Next implementation scope (approved, SUCCESSOR ONLY)

No take-delete code exists yet. Proposed new member needs interface/SQL delegates/native TS adapter/Rust capability takes/WRITE_MAP relation takes/WRITE_MEMBERS/confirming-read single-page takes advice. No native edits. Check all registry gates after additions, including confirming/member-access. Existing deleteTakeRows void contract and mapping stay untouched. Strict native-null validation; no catch/default. Shared SQL one copy. Measure ceilings; approval not automatic. Native deleteTakeRows early empty no-op must preserve caller held no-call branch.

## PR 11589 — FROZEN HOLD

https://github.com/garrytan/gbrain/pull/11589
Head ef406d7a3e8f1f63f8bc5fb7f52a7123df7af331, worktree /var/tmp/c1/m049, branch vorflux/reservation-sweep-order. Do not touch worktree. No marker, new head, rerun, /ship, title/body edit, push, merge or master integration until Ember relays Minder. No final READ_ONLY plan has run, no SHIP_RECEIPT.
Old local origin/master f61acb412544c712d72a7cce30223dbf3562891f; don't fetch/integrate there. gstack1.111.0.0 revisionf1f2864c. `/var/tmp/c1/gs.sh` exports DATABASE_URL for gbrain_m049_test, causing Bun launch guard unless explicit opt-in. Never silently unset and claim same coverage: skill e2e then skips.
Preflight tests-only command was `gstack-ship-preflight --tests-only --base master --lane 'full=bun run test'`.
Completed run exit3: PREGATE_LITERALS flags test/persistence-receipt-true-up.test.ts:227 intentional legacy key persistence.true_up.compacted_through versus new .numeric. No marker authorized. Four Bun launches refused DATABASE_URL preload; Cargo succeeded. Two other attempts interrupted, not receipts. Evidence copied; full originals /var/tmp/c1/final049numeric. Gate log /home/ubuntu/.gstack/projects/garrytan-gbrain/pregate/runs/20261213T125148Z-263634-2da7/lanes/lanes.log.
Full CI exact head succeeded: Test https://github.com/garrytan/gbrain/actions/runs/49105279496 ; E2E https://github.com/garrytan/gbrain/actions/runs/49105283019 ; macOS26 https://github.com/garrytan/gbrain/actions/runs/49105286254 ; native-locks workflow_call inside Test run. Local literal gate did not run as a named CI gate. Two requires-remote receipts null due carry mapping, parent routes separately.

The two requested CWI clear commands are recorded for FUTURE AUTHORIZED use only. DO NOT RUN under HOLD:
```sh
gstack-pregate clear --remote macos-validation.yml/macos-26 --run-url https://github.com/garrytan/gbrain/actions/runs/49105286254
gstack-pregate clear --remote native-locks.yml/native --run-url https://github.com/garrytan/gbrain/actions/runs/49105279496
```
These are the printed `gstack-pregate clear --remote ... --run-url ...` forms with verified exact-head run URLs; no claim they were executed or accepted. Native run is called inside Test. Parent must resolve mapping/approval first.
If cleared later: Minder permits only final /ship READ_ONLY plan once over entire frozen diff including generated files with independent cross-family reader, no fix round. If no path, stop. Earlier Round2 stopped1/4 then key/registry changed: preserve history. No standalone Gemini substitute. PR body needs tiny2–9 test vs production>1000 distinction, one-time old-cursor restart, owner-go-ahead dated line, collapsed receipts; existing body files stale.

## Environment / filesystem

Main repo /code/garrytan/gbrain; handoff branch checked out after delivery. To resume, switch to vorflux/c1-journal (do not merge/cherry-pick handoff artifacts into lane). Only untracked test/zz-tick1-census.test.ts existed before handoff; never product-commit it. Its preserved copy under runners uses original relative imports, so copy back to test/ for use, not run in nested handoff directory.
Postgres17+pgvector localhost55432; /var/tmp/pg/data, socket /var/tmp/pg. Start if needed:
/usr/lib/postgresql/17/bin/pg_ctl -D /var/tmp/pg/data -l /var/tmp/pg/log -o "-p 55432 -k /var/tmp/pg -c listen_addresses=127.0.0.1" -w start
Databases gbrain_test and gbrain_m049_test. Runner arms.sh sets exact opt-in/profile/native addon. Use unset DATABASE_URL then ADDON=/var/tmp/addons/c1j-048.node /var/tmp/c1/arms.sh <output> <files>. TMPDIR=/var/tmp always, never /tmp.
Native addon /var/tmp/addons/c1j-048.node built7da81050b9; sha256 d5a6ae5c1911e93263a1702870b249eda4d49b94d1c546bf96a44f6d8b0b5af9. Binary not committed; rebuild only with explicit scope or restore same verified binary. Node deps installed, Bun configured. Runners refer absolute paths and this addon; new machine needs provisioning.
Disk at handoff:98G total,14G used,79G free,16%. /var/tmp/c1 about1.4G (debug048745M, m049644M). All historical registry worktrees removed; results retained. Remaining worktrees: main ba2135, m049 frozen; debug048/current16fb0858d4 branchdebug/ember-048-current; debug048/probe fd8d01899e branchdebug/ember-048-readonly. Do not mistake these for pushed branches. No background tests/dev servers intentionally running after final handoff. Postgres remains for successor. No preview/browser work, images or recordings.
143 selected evidence/runner files (~3.1M) copied to this handoff branch. No secrets or binary addon included. Local /var/tmp/c1 retains full raw logs, CI huge JSON, old ship run dirs not all pushed. Selected per-stage gate/red/green/revert/mutant files and historical result JSON are preserved. Initial briefs copied in this branch; transcript archive remains /code/.session-history (not committed). No /code/.plans. No pending subagents. Old generated_artifacts checkpoint/blocker docs stale; do not deliver them.

## Successor start

Read HANDOFF and Garry's standing memory; list_tasks. Verify remote ba2135ca4c and tree; switch off evidence branch. Restore runners if machine differs. Keep no-product delete until you have read exact approved ruling above. Run repro first. Send DECISION only for newly discovered real scope/ceiling/contract differences. Never merge or directly message Minder.

https://github.com/garrytan/gbrain/commit/ba2135ca4cf71c49c1dab60b5ccaf51303a2e771
