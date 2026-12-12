# Part 7b handoff (rotation COORD-p7b-rotate-1, Dec 11 2026, 6:30 PM PST)

Scope: every remaining manifest member of items 7.1-7.6 on PGLite, Postgres and Rust, from master 509054b0be.
Rules (unchanged): master TS is the oracle; three-arm strict parity for each new member; no undo (check-master-preserved
before every push); only `git merge --no-ff`; no rebase/amend/reset/stash/force; ~15K source cap, DECISION at ~14K.
Evidence and ledgers from /var/tmp (lost at rotation) are under `handoff/p7b/` on this branch.

## 1. Branches and heads

| Branch | Head | State |
|---|---|---|
| vorflux/part7b (integration) | a403f45164 | Pushed. Holds areas 7.6, 7.1a, 7.4 (to 8c5108a6a9), 7.2 (to 4749fcb851), master a9979b4a8d. |
| vorflux/part7b-71a-handoff | 1053efc84c | Fully merged into part7b. |
| vorflux/part7b-76-handoff | 06864441a2 | Fully merged into part7b. |
| vorflux/part7b-72-handoff | 4749fcb851 | Fully merged into part7b. |
| vorflux/part7b-74-handoff | 18c6f19780 | = merge of part7b into 74; no area work after 8c5108a6a9 (merged). Group d not started. |
| vorflux/part7b-71b-handoff | e97ed8553e | NOT merged. Committed, tree clean. |
| vorflux/part7b-7375 (local only) / vorflux/part7b-7375-handoff | 1d92ae34d0 / 7117a574b6 | NOT merged. 7117a574b6 is a WIP commit of the uncommitted tree at rotation (not gated). |
| vorflux/part7b-handoff | this branch | Cut from a403f45164; only adds `handoff/p7b/`. Do not merge it. |

Master gap: part7b contains a9979b4a8d (merged at a403f45164). If master moves, merge it with plain `--no-ff`.

## 2. Integrated head a403f45164: verified

All exit 0: typecheck (NODE_OPTIONS=--max-old-space-size=12288), regen:all --goldens (no diff), check:regen-all (26 fresh),
check:engine-sql-dynamic, check:silent-read-catches, check:postgres-lanes, check:module-size, check:function-size,
raw-SQL ratchet, guard tests (sql-text, surface coverage, parity coverage, ratchet, export-surface: 52 pass), master-preserved PASS.
At b66c0c5c9b (one merge earlier) the wider registry batch also passed (176: member-access, typed-preparation reads,
owner-IPC confirming reads, shadow write family).

FAILS at a403f45164: `node rust/scripts/check-store-boundaries.mjs`: top-level module `page_version_reads` (area 7.2)
has no row in `rust/scripts/store-boundaries/domains.tsv`. MUST-FIX (one row, then rerun).

NOT RUN at the integrated head: any cargo command, a fresh addon, the parity files on three arms, first-day-fact-bindings.

Source lines vs master (src + rust/crates/*/src, excluding generated): +3827 / -969 at a403f45164.
Unmerged: 71b +796/-400, 7375 (WIP head) +1859/-637 vs 1b801f80ef. Projected total ~6.5K added: under the 14K split line.

## 3. The 7.4 check:engine-sql-dynamic violations

All 17 (part7b-74-b.ts 14, part7b-74-a2.ts 3) fixed in 8c5108a6a9 (sqlFragment + renderFragment; pins compare with binds
inlined via test/helpers/part7b-74-same-statements.ts). Area 7.2's 4 (part7b-72.ts:106/131/160, facts-purge.ts:262) fixed
in 4749fcb851. 0 left at a403f45164. Area 71b's 10 fixed in e97ed8553e (unmerged). 7375 passes on its branch but edits the
guard script itself (see 5.3).

## 4. Cargo: per-worktree CARGO_TARGET_DIR rule and counts to rerun

Rule (COORD-p7b-disk-99-1, corrected; full text `ledgers/DISK-RULE.md`): one CARGO_TARGET_DIR per worktree on the root
disk (`/var/tmp/p7b/target-<area>`, lead: `target-integ`), never shared, never `rust/target/debug` in a worktree; always
under `flock /var/tmp/p7b/cargo.lock` with CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0; `cargo clean`
after each gate and at hand-off; check `df -h /code /var/tmp` (stop above 80%). `bun run rust:build` still writes its
release addon under <worktree>/rust/target (~0.9 GB).

Shared-target period: about 5:30-5:47 PM PST (/var/tmp/p7b/cargo-target, deleted). Every count from it is void.
Counts status:
- 7.2: VALID own-target gate at 0bfcffbd0e (target-7.2): fmt 0, clippy 0, `cargo test -p gbrain-store` 3510 pass / 0 fail,
  gbrain-napi 0. No rust change after it (4749fcb851 is TS/test only). store-boundaries 1 (see section 2).
- 7.4: NO valid count. ct4 (target-7.4, possibly a mixed build started before a merge) failed
  `facts_purge::unfenced_rows_carry_the_trust_tier_and_the_activation_flag` (Null vs "unknown"); the same test passed in
  7.2's own gate. Rerun at the integrated head to settle it.
- 7.1b: NO count in its own target (native `context` fix in facts/cycle.rs; earlier counts came from the worktree or
  shared target). Rerun.
- 7.1a: 1749 store pass in its own worktree target (before the shared period). 7.6: 3505 pass in its own worktree target.
- 7.3/7.5: no rust change.
- Integrated head: run fmt, clippy -D warnings, cargo test -p gbrain-store and -p gbrain-napi in target-integ, then build
  a fresh addon and run every part7b parity file on three arms.

## 5. Open must-fix items (in order)

1. store-boundaries domain row for `page_version_reads` (section 2).
2. Merge 71b (e97ed8553e). Then on the merged head: regen:all --goldens, coverage.ts --write, check:regen-all, typecheck,
   registry batch, cargo gate. 71b's own `regen:all` and `check:regen-all` were not rerun after its sqlFragment commit.
   71b test-first evidence: `areas/71b-unexport-proof.md`, `areas/HANDOFF-71b.md`.
3. 7375 (largest open area; `areas/HANDOFF-7375.md`):
   3.1 C1 not met: on Rust, 10 of 13 purge-mirror cases and the new failed-writes/attribution members end on a typed
       refusal. Serve them (adapters over native methods; native change test-first) and make the cases strict, or show
       master's own Rust refusal point (file:line) and record a DECISION.
   3.2 Three caller tests fail, undiagnosed, in the WIP tree: append-page-operation-lists, attribution-backfill-history,
       rust-owner-ipc-confirming-reads (likely new members missing from its lists).
   3.3 Shared guard edit: `scripts/check-engine-sql-dynamic.ts` vets 8 builders. 6 emit constant text;
       notWithdrawnFactSql/isWithdrawnFactSql take caller subject SQL and were replaced by module constants in the WIP.
       Prefer sqlFragment and no guard edit.
   3.4 Un-export proofs exist only for readLivePageRevisionText and listAdmittedRequestIds (group r); add one per new
       adapter file (incl. purge-mirror).
   3.5 DECISIONs to keep: failed-writes.ts replayWalks (`request_id = ANY` read; the 8707 test pins executeRaw text) and
       segmented-mirror.ts:86 (shared overlayCanonicalBodies, page-state owner).
   3.6 Hand-off list, 67 sites with file:line, R/W, owner: `areas/7375-handoffs.txt` (R/W inferred from SQL text).
4. 7.4 group d (`areas/HANDOFF-74.md`): six reads duplicate-facts.ts:94, extractor-facts.ts:233, fences.ts:198,
   redacted-facts.ts:155, slug-conflicts.ts:371, unwithdrawn-facts.ts:102; two writes unwithdrawn-facts.ts:287 and
   generations/repair.ts:347 (native store functions, on tx). The Rust store keeps the data, so none is a DECISION.
   extractor-facts.ts:215 belongs to 7375 (listActivePositionedFactIds).
5. After 7375 merges listSourceIncarnations: convert the 15 `SELECT id, incarnation::text FROM sources` reads in 7.4/7.5
   repair files (`areas/74-remaining-raw.txt`).
6. Hand-offs, not converted (named for Agent notes): migrations/v0_32_2.ts:102 (9.4); facts/embedding-identity.ts:91
   countStaleFactEmbeddings (6.8); facts/withdrawal.ts (8.5); repair/legacy-twins.ts, origin-twins.ts (8.4);
   persistence/twin-merge.ts, drift-conflicts.ts, preview-approval.ts (6.7).
7. At the final head: fresh addon, all parity files on 3 arms, first-day-fact-bindings (pinned remember refusal unchanged),
   verify, rust-ci-evidence, store boundaries, size checks, source-line count; then /ship (GPT second-model review,
   sliced if over 2 MB). PR only when the coordinator frees a slot.

## 6. embed --stale --facts flip

Done on 71b (unmerged, e97ed8553e): `test/engine-parity/part7-seeded-embedding-withdrawal.test.ts` was red on Rust
(raw_sql refusal) and is 7/7 green on all three arms; extra members listOversizedStaleFacts and lockFactEmbeddingConfig.
countStaleFactEmbeddings (6.8) is not on that command path.

## 7. Agent notes draft

- DROPPED PLAN ITEM (COORD-p7b-remember-1): keyless managed remember Rust flip. Needs ~64 persistence-journal /
  managed-persistence adapters (parts 5.1a/5.1i) plus findActiveSingleFact (6.7) and expireSupersededFact (8.5).
  Blocking sites: src/core/persistence/journal.ts:249, :257; memory-mutations.ts:250; memory-prepare.ts:63, :112, :157,
  :221. Owner: managed mode on Rust. The pinned refusal stays a typed refusal from its original point.
- Part-5 members pulled in (7): readForecastPredictions, readPredictionLedgerEvents, readLatestTakeGrades (5.3);
  readDreamDeferralReceipt, listLaterPersistenceRequests, listCommittedOutputRequests (5.10) - provenance 497bc19dd2
  (src/core/takes-horizon.ts, src/core/forecast-journal.ts, store-members/dream-journal.ts); listSourceIncarnations (5.8)
  - provenance f8b0dd34ee sources.ts and the rotation-3 donor repair-bookkeeping.ts (7375, unmerged).
- Master bug kept at parity: Postgres rolls a bad date `2026-02-30` to 2026-03-02 (postgres.js passes it through
  `new Date()`); the 7.6 case asserts master's rollover on Postgres.
- `_part7bSql` (facade executor getter) is classified `out-of-scope:internal-helper (private; exercised through public callers)`.
- Named differences: byte order on non-C Postgres for listHeldMoveRows, listStruckHeldRows, listUnarchivedSourceRows,
  listAllUnarchivedSourceIds, listFactsReconcileBacklog, listSegmentedPageSlugs, listSlugHolderSourceIds (Rust only);
  connector kinds bound as `= ANY($2::text[])` (guard forbids master's IN list; rows identical); bind renumbering only in
  sqlFragment statements (pins compare with binds inlined); listWriteRequestsByRequestIds: Postgres accepts `{uuid}`,
  Rust refuses it (repairs never send it); readTrustGeneration answers the Rust commit sequence (no trust_policy_state
  row); lockFactRows makes no store call on Rust (the store write transaction holds the store); readReindexSpendInputs
  cannot seed a chunker-lagging page on Rust (setProjectionChunkerVersion not served).
- Served by existing members (no duplicate): listFactsHomeCandidates -> scanUnfencedFactRows; readSourceCheckoutPath ->
  readSourceLocalPath.

D1 follow-ups (file:line | touched by 7b diff | where):
- people-promotion receipts | test/engine-parity/people-promotion-receipts.test.ts:53 | no (no 7.3 purge routes through
  Rust deletePages/purgeDeletedPages) | stays a named follow-up.
- sweepStaleRelationships guard | src/core/cycle.ts:1505 (link-relationships.ts:309) | yes (71b) | fixed on 71b: runs on
  Rust through typed members; 3-arm case test/engine-parity/extract-relationship-sweep.test.ts (red first). Unmerged.
- chronicle store invalidating wrapper | no 7b chronicle write caller | no | stays follow-up.
- clearConversationFacts transaction | src/core/facts/conversation-publication.ts:662 | no (function text identical to
  master) | stays follow-up.
- waiting-read starvation / late-cancel | src/core/persistence/bounded-reads.ts | yes (71a added two names) | not reached
  by the B1 regression, so stays follow-up.

## 8. Environment notes for the successor

- Test Postgres: PG16 en_US.UTF-8 on 127.0.0.1:55434 (user/password postgres); tests need GBRAIN_TEST_ALLOW_DATABASE_URL=1,
  some e2e need GBRAIN_E2E_ALLOW_DB=<db>. Recreate on a new machine.
- gstack: `install.sh --for ship`, then `./setup --host claude --global --no-prefix` in ~/.local/share/gstack; Bun 1.4.4.
- Typecheck needs 12 GB heap; run one at a time (flock), or it is SIGKILLed when several test batches run.
- Conflicts on merge: generated files (adapter digests, goldens, coverage.tsv, status.md) - take ours, then
  `regen:all --goldens` + `coverage.ts --write`; marker-line lists - keep both sides (`scripts/union.py`), keep
  postgres-unit-arms.txt byte-sorted, check DOMAIN_OF for duplicate keys; raw-SQL baseline - lower only (`--prune`).
- Ledgers: `ledgers/` (brief, plan with rulings, manifest, missing-member detail, area member lists), `areas/` (worker
  handoffs, raw-site lists, un-export proofs), `scripts/`.
