# Part 8 handoff 5 (ruling H)

Written 2026-12-12 (PST) by part 8 owner session 98412d73-2e61-41a9-a7d7-54189d93e1b3 after its 4th compaction.

TL;DR: `vorflux/part8` = `vorflux/part8-links` = `a2f5fed0c2` is the accepted checkpoint (ruling p8-ckpt12-1; it also
accepts the part 7b merge cd39de1ca1). Two merges are in progress and NOT accepted: the w82m merge
`vorflux/part8-w82merge2-wip` = `72bca24b1c` and the w85 merge on top of it `vorflux/part8-w85merge-wip` = `9f4496c547`.
At 72bca24b1c, verify fails 3 of 112 checks, and the targeted run is 2233 pass, 3 fail.
We learned that the 3 verify reds are carried from the w82m head ac76ed1dc3 (same 3 checks red there), not caused by the merge.
You should fix those 3 checks and the 3 rerank-concurrency failures on the w82m line, then checkpoint, then finish w85.

Earlier notes still hold: HANDOFF-p8-4.md (`vorflux/part8-handoff-4` = 08df77c727), HANDOFF-p8-3.md (3155b5a6d0),
HANDOFF-p8-2.md (a985ede5a8; rulings in `handoff-p8-2/rulings/`; section 5 still owed) and HANDOFF-p8-1.md (bf0fdcfa63).

## 1. Branch heads (origin, verified 2026-12-12)

| Branch | Head | State |
|---|---|---|
| vorflux/part8 | a2f5fed0c2 | Accepted (p8-ckpt12-1). One doc-only commit (+10/-10, Appendix A items cells) on cd39de1ca1 (the 7b cb7f780e47 merge, also accepted). |
| vorflux/part8-links | a2f5fed0c2 | Same as part8. Fast-forward this line. |
| vorflux/part8-evidence-8 | 039cdbb063 | Evidence for checkpoints 11-12 and the work in progress (README sections + logs). Never merge. |
| vorflux/part8-w82merge2-wip | 72bca24b1c | Plain merge a2f5fed0c2 + part8-w82m ac76ed1dc3. Verify red. FF candidate after fixes. |
| vorflux/part8-w85merge-wip | 9f4496c547 | Plain merge 72bca24b1c + part8-w85 8318f20ff5. No targeted run or verify yet. |
| vorflux/part8-handoff-5 | this note | a2f5fed0c2 + this note only. Never merge. |

Never merge: vorflux/part8-handoff-*, vorflux/part8-evidence-*, vorflux/p9-init-red, vorflux/part8-backup-914f9cfd1b,
any fu-5.3 branch, the old 7b heads 982bea5062 / 705cc32b08 / 7db6af031d / 43b1d4e9d7. No rust-engine/main ancestry.
origin/master = 1cbb948a85 (one batched master merge comes later). Part 7b has a newer round in progress
(MF1-MF8, SF6-SF8, master 60489e6678): take it as one plain merge when the reviewer relays it; MF-RECUT-P8 waits for it.

## 2. w82m merge (72bca24b1c): what is green, what is red

Merge notes: it was first built as a merge of cd39de1ca1 + ac76ed1dc3 (local 801df98dd5, never pushed), then redone on
a2f5fed0c2 with the same resolved tree plus the a2f5fed0c2 boundary doc. The reviewer asked for a2f5fed0c2 merged into
801df98dd5; the tree is the same either way, report that it was redone. Disclosure: `git add -A` ran once in the scratch
worktree during the redo; the staged tree then equalled 801df98dd5 exactly, so no stray file was staged.

Green: regenerated goldens equal w82m's own changes (runtime, types, _classification; plugin diff is minifier names only);
tsc 0 (needs `NODE_OPTIONS=--max-old-space-size=12288`); `--edges` changes only vectors.rs first-site line numbers, so the
boundary doc is unchanged; addon builds; fmt 0; clippy 0; postmerge 0; every gate 0 except verify.

Red (evidence: `handoff-p8-evidence-8/logs/ckpt-72bca24b1c/` and `logs/w82h-checks/`):

1. check:core-world-reads: `src/core/engine-sql/eval-harness-reads.ts module_collection: baseline 0, actual 1`. The
   collection is `const pausesHeld = new WeakSet<object>()` (line ~331), the per-process "one harness pause per engine"
   guard used by `withManagedPersistencePaused`. The checker's own fix text offers: take it from engine settings, or add
   a baseline row with a justification. A baseline row widens a ratchet, so send a DECISION before that. A no-row option:
   keep the held flag on the engine object itself (a symbol slot on `engineCacheKey(engine)`), which keeps the same
   per-engine-object contract.
2. check:chunk-visibility: stale rows in scripts/chunk-visibility-baseline.tsv (row 16 embed-consent.ts 2 -> 0, row 18
   embedding-invalidation.ts 4 -> 3, row 21 embedding-migration.ts 8 -> 7). Rows only shrink:
   `bun scripts/check-chunk-visibility.ts --prune`.
3. check:engine-sql-dynamic, 6 splices. Do not edit scripts/check-engine-sql-dynamic.ts.
   - memory-mutation-reads.ts:122 `trustedSql(ownerReadPolicyFragment('pp', spec.identity, spec.satisfied))`: export
     `memberReadsSql` from src/core/engine-sql/facts-trust.ts (~line 743, private now, already in VETTED_BUILDERS) and
     call `memberReadsSql('pp', { owner: true, identity: spec.identity, satisfied: spec.satisfied })`. SQL must stay
     byte-identical; regenerate export goldens.
   - eval-harness-reads.ts:173 catalog scan (`catalogScanHeadSql`, `catalogScanColumnSql` x2, `catalogScanJoinSql`,
     `catalogScanLiveSql`): identifiers come from `catalogIdentifierSql` (not vetted). Restructure into sqlFragment
     templates whose spans are vetted calls, literals or conditionals. If no clean fix exists, send one DECISION.

Targeted run 2233 pass / 3 fail, all in test/search-post-rerank-concurrency.test.ts ("search op (remote)": the
generated-page read, the alias fan-out entity reads, the page-trust read). The search returns no rows. The same file
passes 7/0 alone on PGLite at the merge and at ac76ed1dc3. Next step: run that file alone on each arm with pt.sh to find
whether it is the Postgres or Rust arm or cross-file pollution in one process.

After the fixes: red, green, revert-red where a test applies; rerun ckpt.sh on one dedicated database with
testlist-ckpt12 (124 files = ckpt11 + 41 w82m test files, in `logs/ckpt-72bca24b1c/testlist-ckpt12.txt`); run the Rust arm
of every hand-resolved conflict test file; fast-forward part8 and part8-links; push evidence; send CHECKPOINT.

## 3. w85 merge (9f4496c547)

17 conflicts, resolved by `logs/w85/resolve.py` as unions (member imports/extends in facts-repair-composition.ts and
part8-facades.ts; store-members/index.ts; chunk-reads.ts; trust-withdrawals.ts; member-access.ts;
test/helpers/postgres-engine-sql-cases.ts; test/part5-rule409-surface-absence.test.ts). engine-raw-sql-baseline.tsv drops
every row either side removed and keeps `src/core/url-source-origin.ts execute_raw 1`. Generated files: ours, then
regenerated (build-adapter-digests, coverage --write 1521/1714, regen:all --goldens); golden diffs equal w85's own.
test/postgres-unit-arms.txt gains test/forget-expiry-zone.test.ts (fixes postgres_arm_unlaned; adds coverage).
Boundary doc: HEAD side, then docrows: total 8,925; one row differs from a fresh render, trust -> generations (13, a
hand-written "+7" tail from w85 commit 3d9a0881c8, auto-merged) — kept as merged; name it in the report.
Green: tsc 0, postmerge 0, gates without verify 0, addon build 0, fmt 0, clippy 0. Owed: targeted run, verify.
Once w82m is fixed, merge the fixed w82m head into this line (plain merge) and rerun the full checkpoint.

## 4. Queue after that

1. w85b (8069d49a3f): check:page-body-readers rows only shrink (else DECISION); tie-break classification;
   readLegacyBeliefTombstones grep evidence.
2. Newer 7b head as one plain merge, then MF-RECUT-P8 (run the no-undo check first;
   listSharedSkillFollowSources is a deliberate rename of an uncalled Rust-only napi export).
3. Owed for READY: HANDOFF-p8-2 section 5; A1 revert-red proofs; B1 report; ASTRA63-P8-VERIFY.md SHAs; export goldens;
   COLLATE "C" notes; must-fix 2 (8.5 privacy); G2-4, P8-G4-5, P8-G4-6; embedding-plane doctor hint fix; one batched
   master merge; retrieval-coverage named test-environment-sensitive (master SQL retrieval-coverage.ts line 245 checks
   pg_snapshot_xmin = xmax); the docrows limit named (`--edges` prints the first 6 items plus "+N more" and fmt() keeps
   only `to::` items, so cli_reads -> facts renders blank; part 7b SF6 fixes it; part 8 does not hand-fill cells).

## 5. B1 (src+rust; tests separate)

| Kind | Item | src+rust | tests |
|---|---|---|---|
| own | prior | +38/-15 | |
| own | item 7 + c1-unit4 | +409/-177 | |
| own | item 8 | +127/-24 | +416/-13 |
| own | G5-40 | 0 | +24/-2 |
| own | shadow-off-cost rename | +21/-21 | +14/-14 |
| own | prepguard | +14/-2 | +4/-0 |
| own | docrows fix | doc only | |
| carried | imp | +177/-45 | |
| carried | flagreg | +66/-18 | |
| carried | w82m (wip, a2f5fed0c2..72bca24b1c) | +1725/-394 | +5129/-247 |
| inherited | 7b earlier | +6100/-828 | |
| inherited | 7b cb7f780e47 | +4375/-751 | +1032/-105 |

adapter-digests.generated.ts is +17/-11 of the w82m figure. The w85 Rust diff is 12 files, +696/-104 (measure the full
w85 B1 at its checkpoint).

## 6. Rules to carry

Plain merges only; no force-push, rebase, amend, reset, stash, broad pkill, `git add -A`, `commit -a`; stage named
paths. Test-first. Do not loosen tests or pins, widen known-red lists, or edit check scripts. Output byte-identical
across PGLite, Postgres and Rust. Full verify after every merge. No PR; never merge to master. At most 2-3 workers.
part5-lineage-closed-direct stays a normal test. A parity sweep never shares its Postgres server with another run.
Every verify and CHECKPOINT carries: "Postgres arm on pg16@sha256:484e8380 (glibc 2.36); a glibc 2.41+ Postgres refuses
the shadow seed (fail-closed, master en-us-v1 table)". Committed text has no chat IDs or personal names.

Machine notes (lost on a new machine): scripts were in /var/tmp/p8/scripts (pt.sh, ckpt.sh, gates.sh, postmerge.sh,
run-sweep.sh); Postgres was docker p8-pg-pin on port 5442 (pg16@sha256:484e8380), databases gbrain_test_pin and
gbrain_test_pin_1..6. Rust build: `CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 bun run rust:build`;
clippy: `cargo clippy --all-targets --locked -- -D warnings`.
