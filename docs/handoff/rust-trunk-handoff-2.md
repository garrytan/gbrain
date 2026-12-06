# Rust trunk handoff (rotation at the p16 READY, Sun Dec 6 2026)

TL;DR: plan p16 is published, the full-unit driver has three arms, and the 5.1a-5.1c PR is proven at cut 5.1c only. Sync 10 (master into rust-engine/main) is merged locally and gated next. We learned that a cut proves only its final commit, so runners test 5.1c on PGLite, Rust and Postgres. You should run the three runners from the runner sheet below and land in the order given.

The rotation was the trunk lead's ruling of Sun Dec 6, 2:45 PM PST. Unless the lead rules otherwise, the outgoing session finishes its in-flight items (section 6), and the new owner takes everything else from this file.

## 1. Owned branches and heads (at this commit)

| branch | head | state |
|---|---|---|
| rust-engine/main | c75cce9076c3f7904c038c7b87e30f9d8023a921 | pushed; sync 10 not yet pushed (section 6) |
| rust-engine/parts-manifest | 0d1b5a9de516748503271091d3d14f206e0f6953 | plan p16, override texts, runner README |
| vorflux/fullunit-driver | 4a1f0fe211fba8bc4ac441e86cc0204f0ed574a9 | full-unit driver with the three arms |
| vorflux/trunk-test-sqlmove-moved | 72922480564d3a9df6b9c843ecee3e26698c3024 | PR https://github.com/garrytan/gbrain/pull/11146 to rust-engine/main |
| vorflux/sync10-prep | 43ce13d662 (local only) | sync 10 merge 211aadcfff plus a cargo fmt commit; pushed to rust-engine/main only after its gate |
| vorflux/trunk-r234 | a19b00dea1b2fd696c7eb0bb5817e766d6d2994b | PR 10934, merged |
| rust-engine/trunk-handoff | d3b2f461a9 | the previous owner's handoff (history only) |

Master is b93a1a938b at this writing. The plan cuts from the merged head G = b8820dcf10 on master e5bdba554e.

## 2. Plan p16 and the proof point

- Manifest: `docs/handoff/parts-5-9-manifest.md` on rust-engine/parts-manifest, section 0 "Round p16".
- Plan: `docs/handoff/parts-cutter/cut-plan.json` (sha1 starts fa62a8ed7d). Cutter: `docs/handoff/parts-cutter/cut.ts`.
- Override texts: `docs/handoff/parts-cutter/overrides.tsv` and `overrides/<cut>/<path>.blob`. One path can carry several texts; the latest at or before the cut wins; `null` ends one.
- A1 per merged PR (graph metric): 5.1a-5.1c 14,429; 5.1d-5.1f 14,317; 5.1g-5.3 14,322; 5.4-5.10 14,018; 6.1-6.8 13,217; 7.1-7.6 4,883; 8.1-8.7 5,602; 9.1-9.4 7,050; PR-A, PR-B and PR-8 148 together.
- Proof point: cut 5.1c is the only proof point for the 5.1a-5.1c PR. 5.1a and 5.1b are commits inside that PR and are not green alone (36 of 71 proof files fail at 5.1a; 5.1b's tree is 5.1a's). The PR body says so.
- Proven so far at 5.1c: tsc 0; 70 of 71 proof files pass alone (agent-register-guards is a known environment failure); Postgres shadow-write-compare 224/0, schema-catalog-golden plus managed-atom-regressions 48/0, doctor goldens 2/0 with TMPDIR=/tmp.

## 3. Runner plan (three runners, one arm each, cut 5.1c)

The full sheet is `docs/handoff/parts-cutter/README.md` on rust-engine/parts-manifest and `docs/handoff/parts-cutter/fullunit/README.md` on vorflux/fullunit-driver.

| runner | arm | command (from the driver branch, after `git fetch origin rust-engine/parts-manifest` and `bun install`) |
|---|---|---|
| 1 | PGLite | `FU_ARM=pglite FU_P=6 FU_OUT=$PWD/../fu-out bash docs/handoff/parts-cutter/fullunit/run.sh 5.1c` |
| 2 | Rust | `FU_ARM=rust FU_P=6 FU_OUT=$PWD/../fu-out bash docs/handoff/parts-cutter/fullunit/run.sh 5.1c` |
| 3 | Postgres | three pgvector/pgvector:pg16 servers, then `FU_ARM=postgres FU_PG_URLS="<url1> <url2> <url3>" FU_OUT=$PWD/../fu-out bash docs/handoff/parts-cutter/fullunit/run.sh 5.1c` |

Postgres: set only FU_PG_URLS (space-separated, one server per URL, database name holds `test`, superuser). The driver sets DATABASE_URL, GBRAIN_ARM_DATABASE_URLS and GBRAIN_TEST_ALLOW_DATABASE_URL=1 itself. Keep TMPDIR=/tmp. FU_P=6 needs about 60 GB; use FU_P=3 on 30 GB.

Later cuts follow in plan order once 5.1c is green on all three arms. The dated plan of record (8 runners): best Fri Dec 11 3:00 PM PST, mid Sat Dec 12 1:00 PM PST, worst Wed Dec 16 12:00 PM PST.

## 4. Landing order (GBrain Minder lands every PR)

1. PR 11146 (test-only, to rust-engine/main): no PR workflow runs on that base, so test.yml was dispatched once on its head (run 47711650554, https://github.com/garrytan/gbrain/actions/runs/47711650554). Send GBrain Minder the heads-up when it is green.
2. Sync 10 to rust-engine/main (section 6).
3. PR-A, PR-B, PR-8 (small PRs before part 5). PR-B (CI pool split) touches the same workflow as open PR 10940: the ordering DECISION is overdue.
4. The part PRs in plan order: 5.1a-5.1c, 5.1d-5.1f, 5.1g-5.3, 5.4-5.10, 6.1-6.8, 7.1-7.6, 8.1-8.7, 9.1-9.4. Each lands only when its last cut is green on all three arms and it has no open must-fix finding.

## 5. Open must-fix items and owed messages, with due times (PST)

| item | due |
|---|---|
| Second-lane brief on rust-engine/parts-manifest (8.7's 104 files; masterOnly goldens 5.1d-9.4 incl. export-surface-golden OOM, engine-sql sql-text, rust-engine.yml guard rows; per-cut regens past 5.1d; rust-tally pins), committed with the 5.10 classes table and the 6.8 table; name path and SHA | Mon Dec 7 8:00 AM |
| READY: part 6 extra files, purge-registry DECISION (21 moves, about 314 A1), guard rows, part 6 Rust-arm answers | Mon Dec 7 10:00 AM |
| Raw-read widening DECISION | Mon Dec 7 12:00 PM |
| owner_unavailable (a) fail-first repro, (b) remaining class with counts, (ii) in-process re-elect plus one rerun of read-only members | Mon Dec 7 6:00 PM |
| owner_unavailable (c) fix or dated ETA; (d) whether error output can show the reason | Tue Dec 8 6:00 PM |
| The 153 files that fail alone on the 5.10 base, and the cutter check (caller needs a later store member; a later cut fixes an earlier break) | Tue Dec 8 10:00 AM |
| Darwin check of three backup roots (~/.gbrain, default TMPDIR, /tmp) on Rust and PGLite | Tue Dec 8 9:00 AM |
| p17 (second lane's results folded into the plan) | Tue Dec 8 6:00 PM |
| PR-B vs 10940 ordering DECISION | overdue (was Sun noon) |
| gbrain-evals PR https://github.com/garrytan/gbrain-evals/pull/658 | open |

Rust-tally pins (round R6): measured rows exist for 5.1i, 5.2, 5.3, 5.8, 5.10 and 6.7; the other cuts still use predicted rows, which matched only about half the files. At 5.10 and 6.7 every pin failure is gone; the remaining failures (8 at 5.10, 13 at 6.7) have other causes.

## 6. In-flight at rotation (the outgoing session keeps these unless ruled otherwise)

- Sync 10: merge master b93a1a938b into rust-engine/main c75cce9076 (11 conflicts resolved; typecheck and verify green). Still to run: the addon build, the #11132 fail-first proof on the Rust arm, the three-arm gate, the Postgres-only goldens, then a plain push and one `rust-engine.yml` dispatch. Report the SHA and the rust-engine and rust-cli-parity run IDs. ETA 8:30 PM PST Sun Dec 6.
- 6.8 full-unit final (plan p15): shards 30, 37, 39 and 55 reran one at a time and completed (rc 123, test failures, not a kill), so no shard was killed a third time. Their failing files rerun alone next; then the class table and a DONE.
- PR 11146 heads-up to GBrain Minder when its test.yml run is green.
- The second-lane brief (Mon 8:00 AM).

## 7. Standing rules

- A1: no merge with an open must-fix finding.
- B1: about 15,000 lines per PR at most, with the parity tests in CI.
- No new shadow features.
- GBrain Minder lands every PR. Never merge, and never turn on auto-merge.
- No Slack IDs and no personal names in repository text.
- Never write or print the environment. Read the one value you need by name.
- Dispatch CI at most once per head. Plain pushes only: no force-push, rebase, stash or --no-verify on shared branches, and never delete a branch.
- Use the full-unit driver for full runs; never a repository-wide `bun test`, and never a full `cargo test -p gbrain-store` (it needs about 83 GB).
