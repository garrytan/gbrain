# Round 23 evidence matrix (EMBER-mu-r23-1)

Base e5049bd9a7. Branch vorflux/mu-r23. Counts are pass/fail. Red = the test commit on the code before the fix (base
addon for the Rust arms). Green = at the fix (worker addon) and, where a row says so, at the integrated head (head addon).
Revert = the fix's non-test diff reversed, tests kept. Arms: pglite, pg (Postgres 17), embedded (in-process Rust addon),
served (served client, env route), config (served client, config route).
Hashes are the commits on vorflux/mu-r23 (worker hashes mapped by commit subject; a hash marked * is a worker-branch hash).
Sections are per worker. The ops section's "C3 STOPPED" row is superseded by the c3 section (C3 was done by a second
worker on top of the ops branch).

## priv

# priv matrix (worktree /code/wt/priv, branch vorflux/r23-priv, base e5049bd9a7, base addon, DB gbrain_w1)
Arms are the two this TS-only work applies to (pglite, pg) unless a row says otherwise. Format red/green/revert = pglite / pg pass-fail.

| item | test commit -> fix commit | red | green | revert | note |
|---|---|---|---|---|---|
| F1 mu-182 | (test-only fix) 4911ad8c39 | n/a | pglite 14/0, pg 14/0 | n/a | Real: DATABASE_URL was read after withEnv cleared it, so the postgres arm ran PGLite. Now read before withEnv; the arm throws if no URL. The real Postgres arm passes: no newly red case. Needs GBRAIN_E2E_ALLOW_DB=gbrain_w1 (db name has no "test" segment) |
| F2 mu-183 | same commit 4911ad8c39 | base file, case alone: pglite 0/1, pg 0/1 (fedKeys.length 0 vs 2) | alone-run pglite 1/0, pg 1/0 | n/a | fixture is now a memoized fedFixture() both cases call; the preview case also asserts the owner reads the skill (stricter) |
| A1 mu-149 | c029e5ef0d -> 0626cea22f | pglite 0/2, pg 0/2 (as-preview-edit-held-rows.test.ts, inline + segmented) | pglite 2/0, pg 2/0 | pglite 0/2, pg 0/2 | Real, both page kinds (page-prepare.ts had `previewReadsHeldRows \|\| storedWriterReadsHeld`, so a non-owner preview fell through to true). Remote key, owner preview and local caller are controls in the same test (remote hides, owner preview + local keep). Neighbours still green: as-preview-page-edit-diff 1/0, as-preview-page-edit-replies 4/0 (pglite+pg). owner-private-fact-edits-gst3064 pglite has 1 failing case (page_body_segmented from ownerC put_page) that fails identically at base with the fix reverted: pre-existing, not mine |
| A2 mu-146 | (new) as-preview-revision-source-hint.test.ts: test commit -> fix commit (see git log, "A2 test"/"A2:") | pglite 3/3 (pass/fail), pg 3/3 | pglite 6/0, pg 6/0 | pglite 3/3, pg 3/3 | Real for put_page, edit_page, append_page (delete_page does not use the hint). The 3 red cases are the personal-source ones; the 3 team-source controls pass red/green (the readable source is still named). One pglite run was killed by a stray SIGTERM (rc=143) and passed on rerun. |
| A5 mu-147 | (new) sync-brain-stdio-admin.test.ts: "A5 test" -> "A5:" | pglite 1/1, pg 1/1 | pglite 2/0, pg 2/0 | pglite 1/1, pg 1/1 | Real. Guard is now `ctx.transport !== 'stdio' && appliesHiddenCitationPolicy(ctx)` (no new ctx.remote read). The HTTP and --as controls stay unknown_tool. as-preview-sync-brain-refusal 1/0 and ops-error-fixes-g3 10/0 still green. |

## A6 (mu-159) DONE
Test commit "A6 test: ..." (new parity file test/engine-parity/served-as-preview-deleted-guest-marks.test.ts), fix commit "A6: ..." (remote-member-policy.ts readableDeleted: preview reads deleted guest refs under previewFloor + resolveExcludePrivatePages + isPrivatePageForCaller), "Parity rows" commit (rust-tally, rust-managed-tally 0/1 stopped by design: bindMemberSource is raw SQL; rust-served-set).
Red (base): pglite 0/1, pg 0/1, embedded 0/1, served 0/1, config 0/1 (only previewOpen: refused, expected answered:1).
Green: pglite 1/0, pg 1/0, embedded 1/0, served 1/0, config 1/0.
Revert: all 5 arms 0/1.
Neighbours green: served-as-preview-policy-floor 3/0 (pglite,pg,served,config); served-as-preview-page-id-guards 2/0 (all 5 arms).
Registration: lead regenerates postgres-unit-arms.txt (new parity file).

## A9 (mu-140) NOT REAL
Probe: added expect(seen.as).toContain('zqTeamLoop') to the open_loops all_sources case in test/as-preview-source-readers.test.ts at base: pglite 6/0, pg 6/0 green with no source change (the all_sources deletion at as-preview.ts:108 happens only in the hidden-set branch, where the ctx is already re-anchored to the member's floor). Kept as a test-only commit (stricter pin). No source change.

## A7 (mu-143) DONE
Test commit "A7 test: ..." (new test/as-preview-owner-all-sources.test.ts: find_pages --source __all__ as owner, controls no-flag/source_id param, member floor). Fix commit "A7: ..." (context.ts sourceScopeOpts: owner preview's __all__ returns {} ).
Red: pglite 2/1, pg 2/1 (owner --source __all__ returned []). Green 3/0 both. Revert 2/1 both.
Neighbours green (pglite+pg): as-preview-source-ladder 12/0, all-sources-sentinel 16/0, as-preview-source-readers 6/0, as-preview-read-scope-floor 2/0, as-preview-historical-source-reads 2/0. check:remote-flag-reads ok.

## A8 (mu-142) DONE
Test commit "A8 test: ..." (new test/as-preview-relaxed-private-find.test.ts: find_pages remote key vs --as vs local, relaxed on/off). Fix commit "A8: ..." (private-visibility.ts resolveExcludePrivatePages: remote===false only short-circuits when no preview policy; as-preview.ts hidePrivate: !owner && !relaxed).
Red: pglite 2/1, pg 2/1 (preview hid private page). Green 3/0 both. Revert 2/1 both.
Neighbours green pglite+pg: as-preview-relaxed-privacy-reads 5/0, as-preview-private-gate 2/0, private-visibility 28/0, facts-arms-remote-private-pages 4/0, as-preview-g2-reader-policy 3/0, recall-question 23/0, engine-alias-policy 4/0, as-preview-shared-skills 14/0, as-preview-cross-source-search-reads 5/0; A6 parity file green on pglite/embedded/served/config.

## a4

| item | test -> fix | red | green | revert | note |
|---|---|---|---|---|---|
| A4 (audience derivation stop past due 2026-12-09) | 8a4b3eeac1 -> 59e6872b00 | rust-access-derive.serial 14/5; parity hidden-exact-identity + labelled-only-floor-stops under the self-check env 12/3 (base addon) | 19/0; 15/0 (A4 addon) | 14/5; 12/3 | Arms with the A4 addon: hidden-exact-identity pglite/pg/embedded/served/config 13/0 each; labelled-only-floor-stops 2/0 each; rust-access-derive.serial pglite 19/0. Pin change: test/engine-parity/audience-derivation-stop.ts deleted and its spreads removed, because the store now derives an audience (access_derive.rs audience form), which is the retirement condition the pin itself names. |

## ops

| item | test commit -> fix commit | red | green | revert | note |
|---|---|---|---|---|---|
| C1 mu-173 | db39e47b0d -> fb627a6dc6 | single bun run 6p/1f | 7/0 on pglite, pg, embedded (arms run) | 6/1 | keyword-paging cursor carries skip |
| C4 mu-175 | 324c44991d -> 2be6cd9ef3 | 0/1 on all 5 arms | 1/0 on all 5 arms (embedded/served/config need 959c60b5ef tally rows) | 0/1 on all 5 | entity-source uses listAllSources |
| D3 mu-107 | efa1550104 -> 138acd841f | pglite/pg 6/0; embedded/served/config 5/1 | 6/0 all arms | pglite/pg 6/0; others 5/1 | cursor floored; tally pin 5->6 |
| D13 mu-162 | a777c0b1d3 -> 589a9e810e | embedded/served/config 1p/1f; pglite/pg pass | all 5 pass (my addon) | embedded/served/config fail | Rust facts.rs + cargo test trajectory_skips_profile_claims_before_the_limit |
| D14 mu-163 | c6685d18a8 -> 80c6a221b6 | embedded/served/config fail | all 5 pass (my addon) | embedded/served/config fail | Rust cjk/filters/page_search + cargo test |
| C2 mu-144 | 64b9c7ae13 -> ff1cf2a12d | pglite/pg 1/0; served/config 0/1 (engine_capability_missing); embedded tally-only | all pass | fix reverted at the head (scratch worktree): pglite 2/0, pg 2/0, embedded 2/0, served 1/1, config 1/1 (the C2 case fails with engine_capability_missing at listActiveAccessMembers) | non-empty case added at 6490337e92 (see ruling2 section): SQL arms and embedded answer the bill; served/config stop on a pinned typed refusal (served-only rustMultiuserStop, due 2027-01-15) |
| C3 mu-156 | none | n/a | n/a | n/a | STOPPED: needs remote-member-policy.ts / remote-arg-scope.ts / remote-whole-ops.ts, session-state.ts, possibly member-access.ts, plus remote-member test pins |
| C5 mu-174 | a01d57ad4c -> f42c56131b | pglite/pg 4/0; others 4p/1f (raw_sql) | 4/0 all 5 | others 4/1 | fixture `member: null` added: pre-existing test defect at base |
| C5 mu-141 | 797a04208c -> 9f376f0ecd | embedded/served/config 1p/1f | pass (served had one beforeEach timeout flake, rerun passed) | 1p/1f | named capability stop (raw_sql), no typed member exists |
| parity rows | 959c60b5ef | | | | hand-edited rust-tally.tsv / rust-managed-tally.tsv (tally --write times out) |

## c3

| item | test commit -> fix commit | red (per arm) | green | revert | note |
|---|---|---|---|---|---|
| C3 mu-156 parity | 8ae49af281 -> 46f4947ea8 (rows 6bf4c12c33) | pglite 2/0 (already correct), served 0/2, config 0/2 (unavailable "session cursor could not be read") | pglite 2/0, pg 2/0, embedded 2/0, served 2/0, config 2/0 (after tally rows) | pglite 2/0, pg 2/0, embedded 2/0 (not on the wire), served 0/2, config 0/2 | fresh remote delta session works on served Rust; two clients keep separate cursors |
| C3 mu-156 claims | 17b044b7af -> 46f4947ea8 | embedded 1 pass/3 fail (engine_capability_missing:session_state) | embedded 4/0 | embedded 1/3 | cursor bound to claim namespace; cross-namespace/local/other-source/malformed/GC-args refused |
| pin changes | | | | | test/rust-owner-ipc-remote.test.ts side-write list gains upsertSessionState, ageOutSessionState, capSessionStatePerClient; test/remote-admit-paths.test.ts SIDE_WRITES gains the same three (named in sideWritePolicy). Both because routes.ts side-write set grew by ruling of this item |

## tx

# tx matrix (round 23). Columns: item | test commit -> fix commit | red (base src) | green | revert | note
Arms: pglite pg embedded served config; counts are pass/fail of test/engine-parity/nested-transaction-handles.test.ts (5 cases: B1 x1, B2 x2, B3 x2).
| B1 | 38abe75d52 -> 1add914689 | embedded 1/4, served 0/5, config 0/5 (pglite 5/0, pg 5/0 reference) | pglite 5/0 pg 5/0 embedded 5/0 served 5/0 config 5/0 | B1 fix alone cannot be reverted by apply -R (later commits touch the same hunks); all three reverted (base src): embedded 1/4 served 0/5 config 0/5 | removeLinksByPagesAndSource is ONE statement on SQL (returns ok) so it is NOT refused; embedded Rust refuses it (atomically opens a savepoint), served accepts it: residual, not changed |
| B2 | 9613d779e5 -> f5a328ed63 | (same red run as above) | all 5 arms 5/0 | B2+B3 reverted (src at B1): embedded 2/3 served 1/4 config 1/4 | per-clone/ref ended flag; served closed child ref now NestedTransactionUnsafeError (was OperationError) |
| B3 | a14c1ae394 -> 6171e12729 | (same red run) | all 5 arms 5/0 | B3 alone reverted: embedded 4/1 served 4/1 config 4/1 | rolled-back continuation refused with plain Error; kept continuation still writes (ended entries no longer count as "inside") |
B1 revert scope (EMBER-mu-r23-2 item 3): B1 was reverted only together with B2 and B3, never alone. The B2 (f5a328ed63) and B3 commits edit the same hunks of the transaction-handle code that the B1 fix (1add914689) adds, so `git show 1add914689 -- src | git apply -R` on the head fails with hunk conflicts. The revert run therefore set the src files of all three fixes back to base and ran the 5-case file: embedded 1/4, served 0/5, config 0/5. The B1 case is red in that run on embedded, served and config. Then B2+B3 alone were reverted (src at B1): embedded 2/3, served 1/4, config 1/4, which shows the B1 case green with the B1 fix present.

Pin changed: test/rust-served-txn-retry.test.ts K4 case wrote through the enclosing handle with putPage from inside a nested callback, which SQL refuses (B1); probe member changed to setConfig (fake tx got a setConfig that records the write). Same assertions.
Regression sweep (embedded/served/config) vs base: transaction-settings*, transaction-failed-setting, page-lock*, nested-callback, derived-links-on-clone, aborted-transaction, transaction-gate/lifetime, served-txn-retry: no new failures (rust-engine-transaction-gate embedded 1 fail, served-arm failures of rust-* files and rust-owner-ipc are identical at base).
Note: one embedded run hung 178 s in a beforeEach hook once (transient, not reproduced).
| B4 (mu-160) | 7b977743c1 -> ad76ad6398 | embedded 0/3 (pglite 3/0, pg 3/0, served 3/0, config 3/0 at base: already ordered) | embedded/served/config/pglite 3/0 | embedded 0/3 | store-returning-order.test.ts: chronicleStore.addAttempt, writerAdminStore.setAdminLockValue, manualLinkStore.insertFenceLinks. Fix = orderedStore proxy in clone-calls.ts. Only embedded was wrong; served orders on server side. |
| B5 (mu-153/164) | ce2c79c44a -> 44274d14c4 | embedded 0/1, served 0/1, config 0/1 (pglite 1/0, pg 1/0) | embedded/served/config/pglite/pg 1/0 | embedded 0/1, served 0/1, config 0/1 | backfill-order.test.ts; backfillSearchVectors moved READ_MEMBERS -> WRITE_MEMBERS (checkpoint '10' vs null). search-vector-backfill 5/0 on 3 Rust arms, rust-engine-member-access 4/0, rust-store-backfill 8/0 |
| B6 (mu-127) | 0bcf3cda39 -> d92e3cfec3 | embedded 1/3, served 1/3, config 1/3 (pglite 4/0, pg 4/0) | embedded/served/config 4/0 | embedded 1/3, served 1/3, config 1/3 | timeline-date-aborts-transaction.test.ts. Fixed in TypeScript (failed-statement.ts failedByDateCast), NO Rust change, no rebuild. Members: addTimelineEntry, addTimelineEntriesBatch only. getTimeline/readNewestTimelineEntryId/readEventProjectionId/deleteTimelineRows/deleteEventProjections/readChronicleBackfillBatch also cast dates but NOT listed: Postgres sends the reads on its read pool outside the transaction (probe: pglite aborts, pg does not for getTimeline+readNewestTimelineEntryId), so SQL arms disagree. Residual. |
| B7 (mu-158) | a4679a5748 -> 4d8e5138f4 | test/rust-served-txn-abort.test.ts 1/2 (pass control, 2 fail) | 3/0 | 1/2 | served-only wire test (fake owner engine). Mid-callback abort now rolls back and ends AbortError (transactionAborted); pre-aborted call changed from OperationError 'cancelled' to AbortError like SQL. rust-served-txn-retry 14/0 |
| B8 (mu-157) | f0da148f62 -> 078798f541 | rust-served-txn-retry 1 new case fails (wrapped error: runs 1) | 19/0 (retry+abort files) | 1 fail | served-only wire test; lostRuns WeakSet marks a callback error after confirmed lost rollback as retryable. Unknown-outcome / rollback failure / wait-die semantics unchanged (rollbackFailures still wins). Control case (plain error runs once) passes both ways. |
| B9 (mu-172) | 9a0df0ca33 -> 87409a1057 | rust-transaction-rollback-failure 2 new cases fail (in process, served) | 11/0; rust-engine-aborted-transaction included 40/0 | 9 pass 2 fail | addon-subclass Brain whose rollbackSavepoint fails (base addon, GBRAIN_TEST_RUST_ENGINE_ADDON). store-members/transactions.ts savepoint throws rollbackFailure(rollbackError, error). Changes in-process nested behavior too: the nested call now ends rust_store_unreadable with the callback error as cause (was the callback error). |
| B10 (M13 residual) | e22d947dbc -> 7b2f2e5eb6 | 2 new single-writer cases fail | rollback-failure file 13/0 (+gate file: only the known base failure 'a parent write made while its nested transaction is open survives rollback') | 11 pass 2 fail | rust-engine.ts commit-error catch and _forceEnd now surface the rollback failure (rollbackFailure(r, error) / (r, store_closed)). |
| D15 (mu-169) | 34ba3b8ed4 -> 716b661ed5 | embedded 4/1, served 4/1 (pglite 5/0) | embedded, served, config 5/0; transaction-settings-order embedded 11/0 | embedded/served/config 4/1 | transaction-failed-setting.test.ts +1 case; tally row 4->5 in HEAD commit. Not compared: the later-call error code (SQL 25P02 vs Rust invalid_state, failed-statement.ts) -- pre-existing deliberate difference, residual. |
| mu-124 | -- | -- | -- | -- | Skipped per lead; residual: timeline.rs:192,240 parse_date and links.rs:194-199 NUL return invalid_argument where SQL gives SQLSTATE 22007/22008 / 22021 messages (the failedByDateCast in B6 matches on message text that already equals Postgres's). Probe: addTimelineEntry with '2026-13-01' in a transaction, compare error code (Rust 'invalid_argument', pglite '22008'; seen in B6 debugging). |

## Integration note (lead)
- backfill-order.test.ts: `range: 10` removed (BrainEngine.backfillSearchVectors takes only lang/checkpoint/tick; tsc TS2353). At the head: pglite, pg, embedded, served, config 1/0. With the B5 fix (member-access.ts) reverted: embedded 0/1, served 0/1.

## rusta

| item | test commit -> fix commit | red (base addon) | green (my addon) | revert | note |
|---|---|---|---|---|---|
| A3 mu-109 | dca4442ca9 -> e623aac43b | embedded/served/config 2 pass 5 fail (exit 134) | pglite/pg/embedded/served/config 7 pass 0 fail | base addon = reverted fix: red | real; age cast saturates (not a bug) |
| D1 mu-110 | 716083a8ca -> 46e9db9dbb | embedded/served/config 0 pass 2 fail | all 5 arms 2 pass | base addon red | pglite+pg pass (reference messages confirmed) |
| D2 mu-108 | 716083a8ca -> 46e9db9dbb | same file | same | base addon red; Rust-side revert: see ruling2 section (executor.rs is D1, verified by cargo; the D2 hunk is napi timeline_queries.rs) | real |
| D4 mu-111 | 98cbf7dc2f -> cf86a1752f | 0 pass 2 fail (embedded/served/config) | all 5 arms 2 pass | base addon red | |
| D5 mu-112/113 | 98cbf7dc2f -> cf86a1752f | same | same | base addon red | |
| D12 mu-129/132/130 | 6327e543e2 -> 2ff5d66ffd | 0 pass 2 fail x3 arms | all 5 arms 2 pass | base addon red | jsonb_text now delegates to shared cli_reads::pg_text::jsonb_text |
| mu-131 | e425c56baa -> 2ff5d66ffd | cargo test red (panicked), confirmed | 16 pass | reverted src: red | fixed with D12 commit |
| mu-114 | none | not done | | | residual: PGLite session TZ is host TZ; Rust has no session-zone formatter for created_at |
Neighbours green (embedded/served/config): timeline 43, timeline-reads 4, timeline-add 6, repair-takes-timeline 11, chronicle-executor 3, cli-reads-ops 25, served-remote-timeline 3; rust-timeline-native-args pass.

## rustb

# rustb matrix (branch vorflux/r23-rustb)
C6 6d24ceaa29 -> 2a9f38ad5f | red embedded/served/config | green 5 arms | revert: base addon (combined)
D10 0a21d6cbd0 -> 2a9f38ad5f | same
D9 5668764ecb -> dff21c270c | getTags revert 55/1 red
D8 3861ee1594 -> 1e10b67efd
D11 7d677ba610 -> e3cb4a2c7d | Rust pin tests/pages.rs was the bug
D7 aef5d44e0c -> 804d2d32d6 | 2/2 red -> green 5 arms
D6 1bfa4525e5 -> bc0652225d (Rust+napi) + 311b1ef167 (TS half, integrated by the lead) | worker: 6/6 with the TS patch, 5/1 without | integrated head: test/engine-parity/search-vector-backfill.test.ts 7/0 on pglite, pg, embedded, served, config (logs int2-svb-parity-*)
mu-165 not done: residual (PGLite session tz = process TZ)

## scan

# scan (worker) matrix — scripts/check-remote-flag-reads.ts, base e5049bd9a7, branch vorflux/r23-scan
Commits: test 23d058cbf5 -> fix 5df0a88e26. Non-parity unit tests: ran on pglite and pg arms via arms.sh (no embedded/served/config: the file selects no Rust arm). Counts are the whole file (66 tests; 61 pre-existing + 5 new).

| item | test -> fix | red (pglite / pg) | green | revert (fix src/scripts reverted) | note |
|---|---|---|---|---|---|
| mu-105 / mu-133 interface extends OperationContext | 23d058cbf5 -> 5df0a88e26 | real; 5 new fail of 66 (61/5) | 66/0 both | 61/5 both (fails) | mentions() now accepts ExpressionWithTypeArguments (identifier or qualified). `class implements OperationContext` is still unseen (not in scope, residual). |
| mu-134 exported alias of isRemoteCaller | same | real: consumer of `export const f = isRemoteCaller` / `const f=..; export { f }` invisible | pass | fails | variable decl with export modifier adds to exported; ExportSpecifier now handles same-name specifier of a local alias. Same-name `export { isRemoteCaller }` was already visible (consumers call it under its own name); covered as a regression assertion. |
| mu-135 `isRemoteCaller (ctx)`, `?.(`, comments | same | real: spaced/comment/optional call counted 0 | pass | fails | removed the astReads direct-call suppression; the AST position equals the regex position and positions are a Set, so `isRemoteCaller(ctx)` still counts once. Regex not widened (prose in comments does not newly count). |
| mu-138 --prune raises code allowance | same | real: count 2/comments 1 -> prune wrote 2/0 and passed | pass | fails | prune refuses (exit 1, file untouched) when min(count,code reads) exceeds row.count - row.comments. |
| mu-139 --write non-exclusive create | same | real: second creator's classified baseline overwritten (deterministic FIFO race test) | pass | fails | writeFileSync flag 'wx' on the create path; EEXIST -> "refusing to overwrite ... created while this ran", exit 1. |

Test note: the red commit was amended once before the fix (a too-broad `not.toContain('created')` assertion matched the refusal message, and a `class implements` case I chose not to widen the scanner for). Red numbers above were re-measured on the final test commit via the revert.
Pins changed: none. No test loosened.

## Real-tree numbers (bun run check:remote-flag-reads)
before: ok (519 rows, 758 reads, ceiling 758); ops and verbs 184 reads, ceiling-ops 184
after:  ok (519 rows, 758 reads, ceiling 758); ops and verbs 184 reads, ceiling-ops 184 — unchanged, OPEN 0. No new reads found, so no SCANNER_VERSION bump and no scope-change marker (SCANNER_VERSION stays 2; baseline untouched).
Guard self-test: `bash scripts/guard-self-test.sh` rc=0 ("61 guard(s) self-tested"; check-remote-flag-reads.ts ok, bad->fail x2, good->pass). Fixtures untouched.
Docs: docs/ci-guards.md remote-flag-reads section and the script header updated.

Typecheck: full `bun run typecheck` was SIGKILLed twice (rc=137, OOM: 12 GB heap while other workers held ~14 of 30 GB). Not completed. Substitute: tsc --noEmit with the repo tsconfig on just scripts/check-remote-flag-reads.ts and test/check-remote-flag-reads.test.ts (and what they import): rc=0, no errors.

## e

| item | test -> fix | red | green | revert | note |
|---|---|---|---|---|---|
| E mu-155 | 27e8a4c651 -> eaf63163bb | 0/2 | 2/0 | 0/2 | test/owner-ipc-reindex-callbacks.serial.test.ts, real PGLite owner on a real owner socket (one seam; the client path is engine-agnostic). Fix: 'tick' joins OWNER_IPC_CALLBACK_KEYS; ensureFactsKeywordIndex's positional notice is a named callback arg (OWNER_IPC_CALLBACK_ARGS). Related: reindex-search-vector(.serial, -pages.serial), rust-owner-forwarded-writes 48/0. |
| E mu-145 | none (residual) | - | - | - | Real but a typed capability stop: learned/learned_keep/learned_undo call sqlEngineKind (engine_capability_missing raw_sql) because the learning ledger (learning/read.ts, decide.ts, kinds.ts) is SQL-only with no Rust store member; gate predates this change set. Port needs a ledger store member: not cheap. |
| E mu-148 | none (residual) | - | - | - | Real: owner-holder.ts:63/:207 skip unique-alias and owner-identity lookup on Rust (lacksRawSql), so calibration on Rust searches fewer holder strings (silent narrower answer, no wrong-person read). Predates this change set; needs a typed alias read member. |
| E mu-161 | none (residual) | - | - | - | Real: slugPrefixAlso (cli-reads-ops.ts:23, store-members/pages.ts:153) and domainPrefixAlso (takes.ts:217) are not in the Rust allowlists; takeOptions refuses typed (engine_capability_missing), never wrong rows. The Rust store has no prefix-union filter (grep: no slug_prefix_also in rust/crates); needs native support in reads.rs/pages.rs/takes. |
| E mu-166/167 | none (residual) | - | - | - | Real: LIST_FILTERS (store-members/pages.ts:153) lacks `where`, so check_claims (claims.ts:47 always sends where), household_due with kinds, and list_pages where refuse typed on Rust. pages.rs has no frontmatter predicate; needs native support. Typed refusal, never wrong rows. |
| E mu-125 | named, no change | - | - | - | Intentional: timeline.rs pins the two-digit day / four-digit year refusals (tests at timeline.rs ~1095-1101); a refusal, never a different day. |
| E mu-126 | named, no change | - | - | - | Intentional/documented: offset-bearing date input; Postgres itself disagrees with PGLite (driver serializes through Date.toISOString), and timeline.test.ts:88-94 documents the omission; Rust keeps the literal calendar day as PGLite does. |
| E mu-128 | named, no change | - | - | - | Intentional: clock.rs admits empty/Z and numeric offsets only, pinned by timeline.rs ~934-945; named zones refuse invalid_argument, never a wrong time. |
| E mu-187 | named, no change | - | - | - | Intentional: rustLegacySpellingStop is the documented Rust stop for legacy decomposed spellings (the store normalizes on put); the case is a pinned stop, not a pass. |
| G4 residual | named | - | - | - | Other internal-only parse_date callers: timeline_queries/event_rows.rs:168,224; timeline_queries/site_reads.rs:292; chronicle_reads.rs:54; timeline.rs:564,615,657,716; takes/horizons.rs:75; takes/reads.rs:80. |

## mu-190 (lead)
| item | test -> fix | red | green | revert |
|---|---|---|---|---|
| mu-190 keyword read bound counts raw rows | 141ef05f99 -> b353d69700 | read-bound 7/1 (19998 rows read > 10000) | 8/0 pglite+pg; keyword-paging 30/0, offset-9922 1/0, evidence-label 13/0 both arms | 7/1 |
Fix: readVisibleRows asks min(want, KEYWORD_COUNT_CAP - read) per batch and stops on a short batch against that ask. TS-only; served/embedded/config arms do not reach this code (the paging is engine-independent).

## Integration fixes (lead, on vorflux/mu-r23)
- Typecheck after the merge (tsc rc 2 -> 0): backfill-order.test.ts dropped `range: 10` (not on BrainEngine.backfillSearchVectors; B5 revert still 0/1 embedded and served); rust-store-backfill-search-vectors.test.ts calls the member with an engine `this` (the D6 merge made it a `this: RustEngine` function).
- check:page-body-readers: the D6 merge added a 6th failure (link-temporal.ts backfillSearchVectors reads `.timeline`). Fixed by moving the seal-timeline read into one shared helper `sealedPageTimeline` in search-vector-backfill.ts that both the SQL engines' backfillPageVectors and the Rust member call; the existing baseline row moved from backfillPageVectors to sealedPageTimeline (same LEAD action, note says moved). Back to the 5 base failures, same files. Head, all 5 arms: engine-parity/search-vector-backfill 7/0, search-vector-backfill-withdrawal 2/0, -range 4/0, reindex-search-vector-pages.serial 4/0, reindex-search-vector.serial 15/0, rust-store-backfill-search-vectors 8/0, owner-ipc-reindex-callbacks.serial 2/0, backfill-order 1/0.
- serial-files manifest: rows added for owner-ipc-reindex-callbacks.serial and rust-served-delta-session-claims.serial (both R1; check-test-isolation --as-parallel flags process.env writes). serial-files.test 10/1 -> 11/0.
- postgres-unit-arms.txt: 17 new files added (check:postgres-lanes 17 problems -> rc 0).

## f3

# f3 matrix (worktree /code/wt/f3, branch vorflux/r23-f3, base e5049bd9a7, base addon, DB gbrain_w7)
Test-only items: "red" = the old test on the probe mutation (false-pass shown) then the tightened test on the probe mutation. Format pass/fail per arm. DB guard needs GBRAIN_E2E_ALLOW_DB=gbrain_w7 (set in my runner).

| item | commit | old test on probe (false-pass) | tightened on real code (green) | tightened on probe (red) | note |
|---|---|---|---|---|---|
| mu-176 | test only | pglite 2/0, pg 2/0 (readerSessionNamespace -> constant 'as:preview') | pglite 3/0, pg 3/0 | pglite 1pass/2fail, pg 1/2 | added exact preview row regex + two-previewed-member test |
| mu-177 | test only | pglite 3/0, pg 3/0 (--as default entity returns found:false/no card) | pglite 3/0, pg 3/0 | pglite 2/1, pg 2/1 | shape() now requires found:true, card.entity.slug and non-empty edges |
| mu-178 | test only | pglite 2/0, pg 2/0 (preview context gets ' unexpected suffix' after the ellipsis; test-level mutation of the as wrapper) | pglite 2/0, pg 2/0 | pglite 1/1, pg 1/1 | compares whole JSON context values, remote <=160 and ends with the ellipsis, as == remote, local == LONG |
| mu-179 | test only | pglite 11/0, pg 11/0 (preview arm returns inserted + page people/zqwithdrawn-example). Also on UNCHANGED code the old remote arm was a successful insert (private member fact, never refused) counted as 'refused' by the name match | pglite 11/0, pg 11/0 | pglite 10/1, pg 10/1 | refused = invalid_params + message starts fact_withdrawn:, no inserted; hook-ran asserted; remote now sends share:true (visibility world is refused up front for a member key) so it is truly refused with no detail. Not a product bug: a private member fact is outside a world withdrawal by design (single-prepare.ts memberPageWithdrawal comment) |
| mu-180 | test only | pglite 23/0, pg 23/0 (bob-key audience-for-carol call replaced by an isError reply) | pglite 23/0, pg 23/0 | pglite 22/1, pg 22/1 | view() requires the entity card slug in the reply |
| mu-181 | test only | pglite 1/0, pg 1/0 (preview append returns {error:internal_error}; run with -t on the append case because the 1.2 MB segmented cases time out under machine load) | full file pglite 4/0, pg 4/0 | pglite 0/1, pg 0/1 (append case) | tail_changed required for remote/as/local + readback shows 'more' not stored |
| mu-184 | test only | pglite 12/0, pg 12/0 (preview list gets an extra leading wiki-example) | pglite 12/0, pg 12/0 | pglite 11/1, pg 11/1 | no sort/WIKI filter; exact sorted ids default+team; real lists were already equal (remote == as == [default, team-example]) |
| mu-185 | test only | pglite 1/0, pg 1/0 (member + preview replies lose the watermark) | pglite 1/0, pg 1/0 | pglite 0/1, pg 0/1 | view() requires watermark.source_id, indexed_through.commit and commits_behind/files_behind keys present |
| mu-186 | test only | pglite 4/0, pg 4/0 (quoteTakes keeps claim unfenced, adds quoted:transcript; src mutation) | pglite 4/0, pg 4/0 | pglite 2/2, pg 2/2 | claim must equal fenceTranscriptText(CLAIM, PAGE); one row; page_slug |
| mu-188 | test only | all 5 arms 43/0 (lookup with a real summary returns null on every arm; test-level wrapper) | pglite/pg/embedded/served/config 43/0 each | 39/4 on each of the 5 arms | PART DONE: successful lookup of the written entry now asserted. RESIDUAL: Postgres arm still not pinned for non-'unchanged' cases (postgres.js serializes through JS Date: T..24:00 Z -> Jul 7 vs Rust Jul 6): that is the documented driver difference, pinning it would pin a driver quirk and make the oracle say Rust must match a JS Date, so left named as residual; the Astra claim that the exact T/Z text gives Jul 7 on Postgres is a driver result, Rust/PGLite keep Jul 6 as the test pins |
| mu-189 | test only | served-fake file (no arms): 14/0 (src probe: served/engine.ts routes the call to the enclosing ref instead of the innermost nested child) | 14/0 (also under arms.sh pglite/embedded/served: see logs mu189-g-*) | 13/1 | fake now records the transaction (Nth transaction call) that took each write; test asserts 4 transactions opened and the write in txn 2 |
| mu-102 | test/rust-access-selfcheck-mode.serial.test.ts + .github/workflows/rust-multiuser-selfcheck.yml (mode step env) | old test, switches lost in lane (KEEP_AMBIENT_ENV=1 + only SELF_CHECK): 2/0 (false-pass) | new test, no switches: 3/0; lane env full: 3/0 | lane env with MULTIUSER lost: 2/1 | new third test requires ambient switches to reach process; workflow mode step now gets the same env as the parity step. RESIDUAL: scripts/ci-rust-multiuser-selfcheck.sh still never requires a positive comparison count from each parity subprocess (not my file). |

## ruling2

EMBER-mu-r23-2 items (added after the ruling at 01:11 UTC). No test was changed to make a fix pass; the pins changed below were stale after a round 23 fix and are named with the fix that made them stale.

| item | test -> fix | red | green | revert |
|---|---|---|---|---|
| C2 empty brain | 64b9c7ae13 -> ff1cf2a12d | served/config 0/1 at e5049bd9a7 (worker matrix) | all 5 arms 2/0 at e5ff66f3fa; 3/0 at 6490337e92 (pglite, pg, embedded, served, config) and 3/0 under the selfcheck env | ff1cf2a12d src reversed at the head in a scratch worktree: pglite 2/0, pg 2/0, embedded 2/0, served 1/1, config 1/1; the failing case is the C2 case, `household_due refused: engine_capability_missing ... listActiveAccessMembers cannot run from a second process` |
| C2 non-empty brain | 6490337e92 (test only) | n/a (no fix: a named stop) | pglite 3/0, pg 3/0, embedded 3/0 answer the one bill (overdue, score 59); served 3/0 and config 3/0 end on the pinned typed stop | n/a |
| D1 Rust side (executor.rs) | 46e9db9dbb test `finish_keeps_the_failure_total_between_zero_and_int4_and_changes_nothing_when_it_refuses` | executor.rs hunk reversed, `cargo test -p gbrain-store --locked --test chronicle_ledger_inputs`: 3 pass 1 fail (panicked at chronicle_ledger_inputs.rs:133: `unwrap_err()` on an `Ok`) | same target at the head: 4 pass 0 fail | (the red run is the revert) |
| D2 Rust side (napi timeline_queries.rs) | 716083a8ca -> 46e9db9dbb | test/engine-parity/integer-range-refusals.test.ts with the base addon: the int4 id case fails on embedded, served and config (worker matrix, as D1); the napi hunk reversed is the Rust-side red (see revert) | head addon (md5 5c2a2fb1): pglite 2/0, pg 2/0, embedded 2/0, served 2/0, config 2/0 | 46e9db9dbb napi timeline_queries.rs hunk reversed, release gbrain-napi rebuilt (5m52s, rc 0), TS wrappers kept: embedded 1/1, served 1/1, config 1/1; the failing case is `removeTimelineRows, updateTimelineDetails, insertCanonicalTimelineRows and readTimelineVersionBody refuse an id past int4`; the Chronicle case passes |
| B1 revert scope | 38abe75d52 -> 1add914689 | see tx section | see tx section | B1 alone cannot be reversed: B2 (f5a328ed63) and B3 (6171e12729) edit the same hunks, so `git apply -R` of the B1 fix fails. B1+B2+B3 reversed together (src at base): the B1 case fails on embedded, served and config; B2+B3 reversed (src at B1): the B1 case passes on config, embedded and served |
| A9 probe | 0b0931d163 (test only) | green at base (not a defect) | test `open_loops: an owner --as preview of every source reads its floor, as the owner's key reads its scope (no refusal for an empty scope)` in test/as-preview-source-readers.test.ts adds `expect(seen.as).toContain('zqTeamLoop')` | n/a |

C2 non-empty, why it is a named stop and not a fix: the placement check (`stalePlacements`, src/core/household/placement.ts:293) reads the member list through `listActiveAccessMembers`. A served client may not send that read to the brain owner (owner IPC refuses it: `member=listActiveAccessMembers capability=access_control via=owner_ipc`). Serving it needs an owner-IPC typed read for the member list and a server-side scope check (the files under src/core/rust-engine/owner-ipc/ and served/), which round 23 did not own. The case pins the stop with a served-only `rustMultiuserStop` (owner: multi-user Rust unit B, due 2027-01-15) and asserts the refusal names `member=listActiveAccessMembers`; when the read is served the pin fails and must be removed.

Stale pins found by the related rerun (head red, base green) and fixed at 1855d72d16 and 77af6d881a:
- test/fixtures/served-member-lists/local-only.tsv: row `readDeltaSessionRow` removed. C3 (46f4947ea8) serves it remotely, and the guard refuses a local-only row that is also a remote read. rust-served-member-lists 5/1 -> 6/0.
- test/remote-admit-dispatchers.test.ts: (a) the reach list of served/remote-member-policy.ts gains `engine.pageAwaitsRederive` and `engine.readGuestRefPages x2` (A6, 2223dacd2b, reads the preview's floor); (b) the three `connection.request(... { txn: String(innermostNestedChild(ref) ?? ref) })` spellings are now `{ txn }` inside `sentThrough` (B2/B3). The pin is stricter: it now requires each `{ txn }` send to be the callback of `sentThrough` and pins sentThrough's last statement (`send(String(innermostNestedChild(ref) ?? ref))`). Mutation check: `send(ref)` in sentThrough -> 34/1. 33/2 -> 35/0.
- test/profile-core.test.ts (3 Rust trajectory cases): D13 (589a9e810e) moved the profile-row filter from the TS member into the store (`excludeProfile`). The fakes now honour `excludeProfile` as the store does (filter by facetOfMetric); expected points are unchanged; the paging case now requires one read per call (`reads` = [undefined, undefined]) instead of more than two. Mutation check: the member without `excludeProfile: true` -> 33/3. 33/3 -> 36/0.
- test/rust-timeline-native-args.test.ts: D6 (bc0652225d) adds `pages` to every keyword backfill batch (empty for chunks). The whole-bound check now expects `{ hi: 0, n: 0, last: 0, pages: [] }`. 4/1 -> 5/0. At base with a base addon in rust/target/addon the file is 5/0, so this was a head regression of the pin, not of the product.

Census seeding-timing rows (finding 5): `cli sync --repo {repo} --no-embed --json` (Rust and Postgres cells equal -> differs) and `salience --json` (Postgres cell equal -> differs). The sync diff is only `$.out.watermark.indexed_through.commit`: each arm builds its own fixture git repo, and a commit SHA hashes the commit timestamp, so two arms that seed in different seconds get different SHAs (here 00:12:10 vs 00:12:11 UTC under load). A sync-only rerun shows both sync rows equal on every arm. salience ranks by recency against the seeding time and moved the same way in r21 and r22. Neither is a product difference: the arms run the same code over inputs that differ only in their timestamps.

UTC-midnight flake (finding 6, not fixed): test/engine-parity/hidden-citation-keyword-count.test.ts, case `a remote member reads the same search and query replies for a hidden word as for an absent word`. When the PGLite reference and the Rust arm seed on either side of 00:00 UTC, the case `search keyword OR at limit` differs only in `effective_date` ("2026-12-12" vs "2026-12-13", `effective_date_source: "fallback"`, the page's created date), and harness.ts:1418 checkRustArm toEqual fails. It passed 4/4 at head and 4/4 at base on reruns away from midnight. A fix needs a fixed clock across both engines (the Rust store has no test clock) or a frontmatter date on the seeded pages (which would stop the case from reading the fallback date); neither was done, because a red run needs a midnight crossing.

Base-comparison caveat: test files that load rust/target/addon directly (rust-timeline-native-args, rust-store-read-lane, rust-engine-spelling-probe-purge) skipped at base in wt-base, which had no built addon. With the base addon copied there: rust-timeline-native-args 5/0, rust-store-read-lane 0/2 (needs a test-hooks addon build, same at head), rust-engine-spelling-probe-purge 1/1 (same at head).

