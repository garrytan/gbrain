# Handoff from session a1293322 (managed mode on Rust, part 2)

Written 2026-12-08 ~02:15 PST. Parent: c4b7c015 (its rulings are not the owner's rulings).
Predecessor: 15196c0c. Handoff before this one: this branch at 6c81b25513.

## Branch heads at origin

| Branch | Head | Note |
|---|---|---|
| vorflux/managed-a1-master | afef18111944271f02d48889defca9f6852be446 | unchanged; base master 72efafbb62 |
| vorflux/managed-a2-handoff | 09edf71ae46e049852994643a9db539c1d83ee54 | fast-forward from 9ec1176641 (4 commits) |

A2 commits added this session:

- a56d48c1df tests: stop after the config names the old engine, before `switched` (--resume; Rust write fails closed)
- 83f7aeb0b2 fix: runFailback/checkedRecord accept that window (`strandedAfterRestore`) and rerun `lastCheck`
- f75c917a21 tests: the same window finished by a plain plan and run (not --resume), and its fail-closed case
- 09edf71ae4 fix: `writeModeRecordText` locks with `SELECT 1 ... FOR UPDATE` (reader guard failed at 9ec1176641)

## B1 (failback strand) - done, accepted by the parent at 83f7aeb0b2

- Red without the fix: all new tests fail with "the config names the pglite engine, not rust"
  (a2-evidence/b1/*red*.summary.txt). The fix patch is a2-evidence/b1/b1-fix.patch.
- Parent condition 1 (plain rerun in the window): tested in f75c917a21, red before 83f7aeb0b2 (2 fail), green after.
- Parent condition 2: the A2 PR Agent notes must disclose the 4 tests added to test/engine-swap-failback.test.ts as a
  plan deviation. Draft text: a2-evidence/pr-agent-notes.md. No PR was opened or edited (out of scope here).

## A2 evidence at 09edf71ae4 (addon sha 91ecbc355d9e0ef7)

- Local lane (a2-evidence/final-09edf71ae4/suites-local.sh): 67 files rc0, 1273 pass / 0 fail / 35 skip.
- PG lane (suites-pg.sh, pgvector pg16 on 55432, db gbrain_test): 15 files rc0, 348 pass / 0 fail / 0 skip.
- `bun run verify`: pass=111 fail=0 skip=1 (check:moved-skills self-skips: skills/moved-skills.json names no destination yet).
- At 83f7aeb0b2 the local lane had 1 failure, persistence-mode-reader-guard (output kept in final-83f7aeb0b2/). It was
  pre-existing from ed43401fa8, not from B1. 09edf71ae4 fixes it.
- Not rerun at 09edf71ae4: cargo test, clippy, fmt, deny (no rust/ change since 9ec1176641).

## A1 suites at afef181119 (addon sha d807da7944f6284e) - done, all green

Runner: a1m-evidence/suites-a1293322/suites-run.sh (port of the old run.sh, same env and lanes), fresh pgvector pg16.
PGLite rows 1-44 are the old run (a1m-evidence/suites/pglite.tsv); this run resumed at row 45.

| Lane | Files | Pass | Fail | Skip | rc!=0 |
|---|---|---|---|---|---|
| pglite (rows 45-116) | 72 | 2059 | 0 | 1 | 0 |
| pglite-parity-rust | 66 | 609 | 0 | 1 | 0 |
| pg (db gbrain_test_a1m) | 116 | 3245 | 0 | 1 | 0 |
| pg-parity-rust | 66 | 610 | 0 | 0 | 0 |

Master comparison at 72efafbb62 (addon sha daee5037e8f15e6c, db gbrain_test_mbase, all 116 PGLite rows), finished
02:46 PST. Tsvs: a1m-evidence/suites-master-72efafbb62/. Every row rc0 on both sides.

| Lane | Head afef181119 | Master 72efafbb62 |
|---|---|---|
| pglite rows 1-44 (head: old run) | 1157 pass / 0 fail | 1157 pass / 0 fail / 9 skip |
| pglite rows 45-116 | 2059 / 0 / 1 | 2059 / 0 / 1 |
| pglite-parity-rust (66) | 609 / 0 / 1 | 609 / 0 / 1 |
| pg (116) | 3245 / 0 / 1 | 3245 / 0 / 1 |
| pg-parity-rust (66) | 610 / 0 / 0 | 610 / 0 / 0 |

The pass count of every file is equal between head and master in all four lanes (per-file join, 0 differences).

## x45 fixtures (45x note, due Fri Dec 11 6 PM PST)

- Restarted 00:24 PST (first launch failed exit 127: the script was not on disk yet). fx45/a1293322/run-x45.sh.
- At 02:46 PST: PGLite 94,000/270,000 writes at 8220 s; PG 71,000/270,000 at 8306 s; retries=0 on both.
- PG passed 56,000 with no DIAG line (0 in either log). The steps 55k->56k->57k took 108 s and 103 s, against 526 s
  at the old failure. So the old "1 Git effect(s) ... still open after the wait" did not reproduce, and its root cause
  is NOT known. The 2-minute claim lease outlasting the 120 s bound is still an unproven hypothesis.
- The builds were left running; they stop when this machine stops. Log tails: fx45/a1293322/*.log.tail.
- These builds run on this machine only. A successor on a new machine must start them again (about 7.5 h or more).

## What remains

1. A1 READY (due Wed Dec 9 6 PM PST): refresh the PR body from a1m-evidence/pr-body-draft.md with the suite table above,
   the master comparison, every guard (guards-compare.md) and the qualified identity (28 crate files equal master,
   journal.rs +140, facts/embed_backfill.rs absent on both). Do not claim byte identity with c1243c6e63.
2. 45x note: fixture builds, DIAG root cause of the Git-effect wait, then swap/census/digest-bench at 4KiB and 1MiB.
3. A2 READY-FOR-TRUNK at 09edf71ae4: accepted by the parent. The A2 PR body must carry a2-evidence/pr-agent-notes.md.
4. A1 TS half: after part 9 (2116e58b24) lands on master.
