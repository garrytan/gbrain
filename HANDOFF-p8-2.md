# Part 8 handoff 2 (owner session 749d346e, brief EMBER-p8-successor-5)

TL;DR: The checkpoint line is pushed to `vorflux/part8-ckpt` = `43aa8b7b60`, not to `vorflux/part8`. Full verify fails only the 3 allowed 7b reds. The targeted Rust-arm tests fail 3: 1 new red from the fxe merge (take-proposals UTF-16 order case and its tally pin), plus the known engine-surface-coverage red. `vorflux/part8` stays at `c1f10d278e`. Ruling H (handoff after 4 compactions) caused this handoff.

We learned: a merge that keeps both sides of a test file conflict can still leave a tally pin wrong. You should run the Rust arm of every test file that had a conflict before you push a checkpoint.

## 1. Branches (all confirmed with `git ls-remote` at handoff, 2026-12-12 ~00:15 PST)

| Branch | SHA | State |
|---|---|---|
| vorflux/part8 | c1f10d278e | Last pushed checkpoint. |
| vorflux/part8-ckpt | 43aa8b7b60 | Next checkpoint line. NOT green (see 2). |
| vorflux/part8-flagreg | c1aa6f15e1 | Done. Ruling dbonly-2 is satisfied. Merge it whole. |
| vorflux/part8-imp | 3336cb8b45 | Six adapters + revert-red + regen done. replaceDerivedLinks options NOT started. mf6 NOT started. |
| vorflux/part8-w82m | ac76ed1dc3 | w82fix done. Not merged into the part 8 line yet. |
| vorflux/part8-w85 | 8318f20ff5 | w85a Task B done. Part C (merge part 8 with cut 8.2) NOT started. |
| vorflux/part8-w85b | 8069d49a3f | Groups 4, 3, 2 and the journal.ts switch done. check:page-body-readers red. |
| vorflux/part8-handoff-2 | this branch | Based on 43aa8b7b60. |

## 2. Checkpoint line `vorflux/part8-ckpt` (on top of c1f10d278e)

Commits: 6e3c07825e fxc merge, 2577a32f15 regen, 07f14e86ef fxa merge, 527fead4b5 store-boundary fix, 5bca091142 regen, 01306ca257 fxe f08f7001bd merge, 43aa8b7b60 regen.

ckpt4 gates (addon /var/tmp/p8/addon-ckpt4.node, DB gbrain_test_p8_1; logs in handoff-p8-2/logs/):
- build, fmt, clippy: 0. postmerge: all 0 (prune, regen, cov, gold, sqltext, plugin, orphan, rawsql, bodyreaders, silent, storeb, guards, regenall, tsc).
- master-preserved, module-size, function-size, raw-sql-ratchet, rust-ci-evidence, store-boundary, store-boundary-tests, postgres-lanes, tsc: 0.
- verify: 3/112 fail, exactly the allowed 7b reds (check:test-isolation, check:newlines, check:engine-sql-brands).
- Targeted Rust-arm tests (handoff-p8-2/logs/fxe-tests.txt): 157 pass / 3 fail.
  - OPEN, NEW: test/engine-parity/take-proposals.test.ts "released failure tombstone slugs come back in UTF-16 order" fails on the Rust arm. The tally pin "compares 6 cases and stops on a typed refusal in 6" fails; the Rust arm reports 5 equal / 6 refused. The fxe merge resolved this file by hand: HEAD's per-case pin comment, text "six cases compare", expect `{compared: 6, refused: 6, diverged: 0}`. Find out whether the 6th case should be equal (fix the Rust member, test-first) or whether the merge took the wrong pin. Do not loosen the pin.
  - OPEN, KNOWN: test/engine-surface-coverage.test.ts: listCatalogRelations and readCatalogSchemaVersion are unclassified (from fxd; also red at the cb3216 base and on imp and w85b).
- Also still expected open: test/postgres-rls-scope-inventory.test.ts wants `"findLiveTakeId": "none"` (member from fxb 48f04b769d). Not in the ckpt4 targeted list; check it.
- Boundary doc totals differ by branch (ckpt 8,814; fxe 8,816; w85a 8,839). Re-derive with --edges after each merge.

## 3. Next steps, in order

1. Fix the take-proposals red on the ckpt line (test-first). Classify the 2 engine-surface-coverage members by cut. Re-run ckpt.sh. When green, push to `vorflux/part8` as a fast-forward and report CHECKPOINT.
2. Merge origin/vorflux/part7b 9f7deeca95 (ruling-7b-merge-1; or a newer 7b checkpoint if Ember names one). 2-parent merge, keep both sides, full verify. Re-check whether the 3 allowed reds are now gone.
3. Merge vorflux/part8-flagreg c1aa6f15e1 whole (c486a08c94 alone fails module-size). Full verify.
4. imp: build replaceDerivedLinks lineGrammar/wanted/temporalBody per rulings/ruling-imp-links-1.md. import-command must be 4/4 equal on the Rust arm. Then merge part8-imp, full verify. Then mf6 per rulings/ruling-mf6-1.md.
5. Report CHECKPOINT with exact contents (7b, flagreg, db-only init + test, init fixes, fxe, store-boundary fix, part8-imp). Say if the 6-member import slice and the replaceDerivedLinks options are in it.
6. Merge w82m (44-file list /var/tmp/p8/logs/sweep-w82-list.txt). Then run w85a Part C.
7. w85b: resolve check:page-body-readers (baseline rows 670 and 675 stale; 4 new rows in src/core/engine-sql/question-reads.ts:33,60,63,88; net +2). Read the donor scripts/check-page-body-readers.ts first. Do not edit the checker; if rows cannot only shrink, send one DECISION. Then tie-break classification (resolvePersonTypes, readStaleMentionScan), readLegacyBeliefTombstones grep evidence, final gates.
8. MF-RECUT-P8 (rulings/ruling-recut-c1-1.md): 21 adapters from vorflux/part8-backup-914f9cfd1b. NOT STARTED. Push the import slice first.
9. G5-40: harness.ts checkRustArm lines 521-549, test-first.

## 4. Rulings in force

A-L unchanged. K: name the COLLATE "C" byte-order sibling sort in RUST_ENGINE_INTERFACES.md "Text order" and in READY. Files in handoff-p8-2/rulings/:
- import-slice-1, mf6-1 (= A: hand-port listExactIdentityCandidates, rankEntities, readRankCoverage from fu-5.3-rust 2a03914192, then `cherry-pick -x 313c718d2d 541ecd0a38`; own B1 line).
- 7b-merge-1, recut-c1-1, imp-links-1 (= A; B and C refused), dbonly-2 (= A; DONE on flagreg).
- EMBER-p8-flagreg-1: c486a08c94 approved. EMBER-p8-dbonly-1 = A: name the refusal message difference in READY.
- Part 9 relay: INIT-ROUTING, INIT-OPTIONS, INIT-CONFIG, INIT-ERRORS, EMBED-UPGRADE, `init --force --rust` internal_error, NO-EMBED-HINT struck from the open list. Their A1 revert-red proofs are still owed at READY.

Hard rules: plain merges only (no force-push, rebase, amend, reset, stash, broad pkill). Test-first: red, green, revert-red. No loosened tests, no wider known-red list, no check-script edits. A1: no must-fix deferred; byte-identical across engines. No master undo, no rust-engine/main ancestry, no PR, never merge to master. Full verify after every merge. At most 2-3 parallel workers. Reports to Ember: READY, BLOCKED, DECISION, HANDOFF or a checkpoint SHA, one short message each.

## 5. Owed for READY

- G5-40; ASTRA63-P8-VERIFY.md SHAs; B1 size report (own / carried / inherited / import slice / mf6 / links options / MF-RECUT); one batched master merge.
- A1 proofs, including the init revert-reds; export goldens; Text order notes.
- dbonly refusal message difference: message contains "--rust sets up a database-only brain"; reason invalid_flag, code invalid_params, exit 2 match PGLite. Receipt compared with engine, path and ids masked.
- Keyed `init --db-only` gap: no 3-arm keyed test (Rust initSchema does not record embedding model/width; cut 5.1i).
- Fixture diff for test/fixtures/init-rust-disconnect-child.ts (flagreg bd1fe18ff9; values captured from a real addon run of cb3216f8e9; test file byte-unchanged; proofs disc-revert-unguarded 0/2, disc-revert-removed 0/2, disc-green3 2/2).
- Dropped-member table (results/imp-dropped-members.md: 44 a1, 35 a2, 1 b, 19 c) and donor tests not carried (w82fix: rust-embedding-effect, rust-init-embedding-config, rust-embedding-install-column x3, rust-init-embedding-width.serial cases 2-4, rust-vector-search-cli.serial; restore from e9846c748c when 5.1i lands).
- w82m notes: +1 body-reader row (FALSE_STAMPED_SQL); chunks.json `ORDER BY key COLLATE "C"`; Rust vector search still refuses where/afterDate/beforeDate.
- w85b: changed sort orders (countWakeWatches, listWakeCrons, findActiveAccessTokens, listEdgeContradictionCandidates, listLinkContexts `ORDER BY context COLLATE "C" LIMIT 3`); getJob carried though member-cut.tsv says 5.10; 2 proposal-apply Rust refusals remain (need donor page-mutations.ts / preadmit-cache.ts, outside 8.5).
- w85a: fence-overlay still refuses (readFenceOverlayRows); 12 missing 7.x members listed in results/w85a.md.
- Tally pins moved.

## 6. Machine and tools

- Postgres: postgresql://postgres:postgres@127.0.0.1:5441/<db>; tests need GBRAIN_TEST_ALLOW_DATABASE_URL=1. DBs: gbrain_test_p8_1 (ckpt), p8_2, p8_3, p8_4 (flagreg), w1-w6.
- Scripts (copies in handoff-p8-2/scripts/): postmerge.sh `<wt> <tag>`, pt.sh `<addon> <out> <files>` (PGURL env), run-sweep.sh, gates.sh `<wt> <tag>`, ckpt.sh `<wt> <tag> <addon> <db> <testlist>`.
- Rust build: `flock /var/tmp/p8/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 bun run rust:build`. Run tsc only flocked. regen:all can OOM (exit 137); rerun.
- master-preserved: `git show origin/master:scripts/check-master-preserved.ts > /var/tmp/p8/mp-checker.ts`, run per brief-common.md.
- A new machine does not have /var/tmp/p8. Rebuild addons from the branch heads.
- Cleanup owed on the old machine: gbrain-base, flagreg, w82fix, w85, w85b, imp worktrees; cargo targets in /var/tmp/p8/targets; /var/tmp/p8/h-* homes; /var/tmp/p8/capture; /var/tmp/p8/flagreg-wip.

## 7. Workers

No worker runs at handoff. w85a, w85b and imp each stopped at a pushed head with a result file (handoff-p8-2/results/).
