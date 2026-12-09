# Parts 8/9 paused continuation tools

## TL;DR

We learned the 8.7 marker changed isolation after a read. Keep the marker read-only only, and initialize each census transaction with beginSnapshotRead({ readOnly: true }). Wait for Ember to relay dependency landing before more work.

Authority: EMBER-parts89-packets-route, December 9, 2026 PST. This supersedes earlier owner routing for 5.9. No new approval required for the completed scope.

## Resume safely

1. Read the standing owner instructions and the rotation handoff one directory above.
2. Restore the tools from this directory to `/code/.plans/`. Scripts preserve their original absolute checkout assumptions; inspect before running. Do not blindly rerun merge/propagation code.
3. Recreate numeric worktrees from verified origin refs. `heads.json` captures local heads at pause; compare with live origin before use.
4. Install frozen JS dependencies without lifecycle scripts in an isolated HOME; no credentials or production configuration. The tools expect Bun and Rust toolchains already installed.
5. Recreate scratch PG17 only: en_US.utf8 UTF8, vector/pg_trgm, port55489, userubuntu, databaseparts89_enus_test. Start with explicit `-p 55489 -k /var/tmp/parts89-successor/pg -h 127.0.0.1`; port/socket options are not persisted by pg_ctl. Never use the user's production DB, config or lock.
6. Serialize builds/typechecks with `/var/tmp/parts89-heavy.lock`; serialize DB tests with `/var/tmp/parts89-db-tests.lock`. Exact addon sourceDigest must equal engineBuild. Never treat a stale addon as evidence.

## Binding state

- 8.5 approved four fixes pushed1042055a5e0645007fed2a86a8ad1c151a7d6a86; +49/-34 production lines9files. Ordinary/managed32pass0fail. FulltscPASS. No-undoPASS against427f5b2504.
- 8.7 marker fix follows161d996fd674329c32c55511f1ff3a35db231ee2; final head3c90b793f3dd18c0c93cac6d2c163080cd255516 in heads.json. Production delta+4/-4 across2files. Marker-after-read pretest: PGLite/Postgres25001, Rust25006. Posttest all3:17pass0fail,14Rust equal0stopped. Managed same. Census provider race test:2pass each of3engines. FulltscPASS. Post-push no-undoPASS0/18 vs origin/master60cf0822f59f417d244544daca97fbeabc3ea5ce.
- 9.3 A1 remains a must-fix gate: refusal-swallows-lane4.test.ts:85. Do NOT port73c7d90128 hunks. Wait for parts5,6,7 to land, plain --no-ff merge master, rerun the proof. Swallowed raw refusals are correctness bugs, not accepted gaps. No pin relaxation.
- 5.1a belief-purge raw SQL reproduces on exact owner54a7a72451f683fd828a0ec0196ddaa0eededb93; Ember routes it. No parts8/9 edit.
- 9.4 stays HELD and UNEDITED at4dd0af4b641e6d70fbe682122a923d971d47fa2c. Receipt sub-slice must land first or same slot, never9.4 first. Open: unknown vs healthy-empty receipt bytes; seven held repair/doctor positives; duplicateinsertPinnedQuestion property TS1117. Draft and landing-order files retain these items.
- Accepted group9.1–9.4 source ownership7632 vs~15K, including conservative residual charge. Complete masterdiff126956; inherited lines separate. Final prerequisite comparison still needed.
- Master RLS fixtures byte-identical;38vs37 belongs part6. No506fixture expansion. Preserve part6COLLATE C and RustTransactionScope.statements. Never merge part5heads into numeric cuts. No PR/CI/GHcomments/reviews/ship/other-sessioncontact. Only plain --no-ff merges, no rebase/reset/stash/amend/force.
- Original21residuals:17part5,3part6,1part8. listTakeNudges populated ordinary/managed2pass47expects; no master raw counterpart, not master-equivalent. Remaining20 incomplete/unpaired; ownedContentBlocker separate.

## Verification limits

Owned sweep result JSON records initial failures, not final clearance. Registration repairs passed separately. CJK guard restored through9.3; parity remains typed refusal, not positive equality. 9.4 intentionally did not receive that propagation. Some other missing tally registrations remain local/absent. Do not infer READY from build or tsc success.

All native cuts built with source receipts; repaired8.3 addon rebuilt. All-cut tsc passed81–93 (82separate);94fails duplicate property. No test report or PR exists. Exact owner7 addon cannot build due missingwithdrawals_of_with_v2; owner replay BLOCKED, not no. Owner5 marker replay blocked absentmember; Ember subsequently proved regression OWN8.7.

Scratch PostgreSQL stops at pause. No active compile/test jobs remain. Raw machine logs are not portable; owner packets preserve verbatim evidence. Do not attach raw logs by default.
