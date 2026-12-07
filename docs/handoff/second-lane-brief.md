# Second lane brief: late cuts, masterOnly goldens and the macOS CI split (Mon Dec 7 2026)

TL;DR: the second lane makes cuts 5.1d to 9.4 green on the files that fail there for reasons the first lane does not touch: the
104 files that fail at 8.7, the 17 at 9.4, the masterOnly goldens that need text per cut, the Rust parity tally pins per part,
and the macOS CI split (commits 267d3da114 and 4ba7ad3221 with their rust-engine.yml lane rows), which no longer goes in PR-B.
Its results go into plan p17 as override texts, plan moves and pins. p17 is due Tue Dec 8, 6:00 PM PST.

The trunk owner (the session that took over the trunk at rotation R152) assigns this lane and receives its report. This brief
was written by the outgoing trunk owner, as the trunk lead's ruling of Sun Dec 6, 1:20 PM PST asked.

## 1. Done means

All of these hold, each with evidence in the report (section 6):

1. **8.7.** Each of the 104 files in `failing.recap-corrected.tsv` at cut 8.7 has a verdict, and each verdict that is not "red on
   master too" has a fix in the plan (a move, an override text, or a pin). After the fix, each fixed file passes alone at cut 8.7
   on the PGLite arm, and on the Rust arm when it is a parity file.
2. **9.4.** The same for the 17 files at cut 9.4.
3. **masterOnly goldens.** For each cut from 5.1d to 9.4, the cut tree carries golden text that matches what the cut's own code
   produces, as override texts (`overrides.tsv` plus `overrides/<cut>/<path>.blob`, the p16 format). At least:
   `test/export-surface-golden.test.ts` (its exports and types JSON), the engine-sql sql-text golden
   (`test/engine-sql-sql-text.test.ts`), `test/engine-sql-fact-cache-watermark.test.ts`, and the per-cut generated files the
   cutter does not rebuild (`src/shadow/adapter-digests.generated.ts`, `test/engine-parity/coverage.tsv` rows,
   `test/fixtures/goldens/migrations/records.json` at 5.1i).
   Each golden passes alone at each cut where it changes, and at the last cut of each PR.
4. **export-surface-golden memory.** The test was killed for memory at cut 5.10 (rc 137, under a 9 GB cap). Either it passes
   under 9 GB at every cut, or the report gives its peak memory per cut and a fix with a date.
5. **Rust parity tally pins.** Each part PR carries rows in `rust-tally.tsv` for the parity cases it places (no record mode, never
   `GBRAIN_TEST_PARITY_TALLY_OUT` as a pass). With those rows, every parity file that the tally made red passes on each part's last
   cut on the Rust arm. Start from the measured rows in `parts-cutter/proof/rust-tally/` (section 2).
6. **macOS CI split.** The changes of 267d3da114 and 4ba7ad3221 (`.github/workflows/rust-engine.yml`, `scripts/rust-engine-pool-split.ts`,
   `scripts/rust-engine-pool-weights.tsv`, `scripts/structural-suites.tsv`, `test/scripts/ci-runner-routing.test.ts`,
   `test/scripts/rust-engine-addon-shards-workflow.test.ts`, `docs/TESTING.md`) are placed in the part cuts, not in PR-B, with the
   rust-engine.yml lane rows each cut needs (the guard rows that `test/scripts/ci-runner-routing.test.ts`,
   `test/scripts/rust-engine-addon-shards-workflow.test.ts` and `test/scripts/rust-cli-parity-workflow.test.ts` read). The
   rust-engine.yml override from PR-B to the end of the chain (the unread `"part":"1/1"` field, manifest section 0, round p16) is
   replaced by this placement or kept with a reason. The two workflow tests pass alone at each cut where their text changes. PR-B
   either becomes empty and is removed from the plan, or keeps only what is left, and the report says which.
7. The lane's changes are committed to `rust-engine/parts-manifest` as plain commits, and the plan still cuts: `bash cutter/publish.sh`
   returns 0 on the round, and `cut.ts <cut> --list` works for every cut.

## 2. Inputs (all on origin)

| input | where | SHA |
|---|---|---|
| Plan p16 with rounds p16.1 and p16.2, cutter, override texts, runner sheet | `rust-engine/parts-manifest`, `docs/handoff/parts-cutter/` | the commit that adds this brief |
| Manifest, section 0 "Round p16" | `rust-engine/parts-manifest`, `docs/handoff/parts-5-9-manifest.md` | same |
| Late-member checks (static and dynamic) | `rust-engine/parts-manifest`, `docs/handoff/parts-cutter/generator/` (`LATEMEMBER.md`) | 728c2ed414 or later |
| Full unit results at 8.7 (plan p14) | `vorflux/fullunit-8.7`: `failing.recap-corrected.tsv`, `verdicts.recap-corrected.tsv` (104 files) | e3bd5943cd |
| Full unit results at 9.4 (plan p14) | `vorflux/fullunit-9.4`: the same files (17 files) | 46423a0283 |
| Full unit classes at 5.10 (plan p15) | `docs/handoff/parts-cutter/proof/fullunit-5.10-classes.tsv` | this commit |
| Full unit classes at 6.8 (plan p15) | `docs/handoff/parts-cutter/proof/fullunit-6.8-classes.tsv` | this commit |
| Measured Rust tally rows per cut (round p16 R6) | `docs/handoff/parts-cutter/proof/rust-tally/meas-<cut>.tsv` | this commit |
| macOS CI split | `rust-engine/main` | 267d3da114, 4ba7ad3221 |
| Full-unit driver (three arms) | `vorflux/fullunit-driver`, `docs/handoff/parts-cutter/fullunit/` | 4a1f0fe211 |
| Merged head G and master base | G `b8820dcf10`, master cut base `e5bdba554e` | |

Class columns in the two classes files: class, file, failing cases, then `rc/pass/fail` alone on the cut tree, on the cut tree
with G's test text (`gcopy`), on G, and on master. Classes:

- `cut-caused`: fails alone on the cut, passes on G.
- `test-copy`: fails on the cut, passes on the cut with G's test text. The test text belongs to a later or earlier part: move it.
- `load(passes-solo)`: fails only in its shard.
- `G-and-cut`, `G-and-master`: fails on G too, or on G and master. Not a cut defect.

Counts. 5.10: 89 cut-caused, 93 test-copy, 4 load, 3 G-and-cut, 8 G-and-master, 1 killed (export-surface-golden).
6.8: 74 cut-caused, 100 test-copy, 4 load, 2 G-and-cut, 7 G-and-master. Cut-caused and test-copy rows at 5.10 and 6.8 are input,
not scope: the first lane's re-cut of part 6 owns them. Use them to check that a lane fix does not move a file that the re-cut needs.

What the first look at 8.7 found (verify before you rely on it): 55 test-copy, 8 code (calibration-cli, cli-flag-validation,
engine-swap-cli, rust-owner-ipc-remote-mark-tools, rust-owner-ipc, shadow-follow-producer, shadow-follow, shadow-write-compare),
37 the same as G (the doctor goldens, engine-sql-*, rust-owner-forwarded-writes with 22 failing cases,
scripts/rust-cli-parity-workflow because `.github/workflows/rust-cli-parity.yml` is absent at 8.7). At 9.4: 12 cut-caused, all
with a test text equal to G's, so masterOnly text is the likely cause: build-llms, the doctor content, hot-checks and json goldens,
engine-sql-fact-cache-watermark, engine-sql-sql-text, export-surface-golden, rust-parity-tally, and scripts/ci-runner-routing,
classify-tests, postgres-lane-coverage and run-verify-parallel.

Measured tally rows exist for 34 cuts, 5.1i to 9.3 (`meas-<cut>.tsv`: cut, file, then the equal, stopped and diverged counts on the
Rust arm). 9.4 and the cuts before 5.1i have none. The predicted rows that R6 started from matched only about half the files. The
proof with measured rows ran only at 5.10 (124 files, 116 pass) and 6.7 (183 files, 170 pass): every tally failure was gone, and
the rest fail for other reasons (import-command, import-path, reads-privacy, search-privacy, search-private-fence, search-reads,
slug-normalize, trust-floor-refusal; at 6.7 also managed-recovery-on-rust, sync-stamp, writer-status, collate-persistence-b,
writer-admin). The R6 report itself was not written.

## 3. Known red, not in scope

From the full unit runs at 5.10 and 6.8 (each fails on G or on master too):

| file | cause |
|---|---|
| test/doctor-content-golden.test.ts, test/doctor-hot-checks-golden.test.ts | a TMPDIR other than /tmp moves used_bytes; run with TMPDIR=/tmp |
| test/effect-git-secret-gate.test.ts, test/sync-partial-clone-2331.test.ts | git older than 2.51 |
| test/setup-codex-bare-path.test.ts | a bun in /usr/bin, or the cli-spawn PATH drop |
| test/skill-resolver-module-graph.test.ts | fails on master and on G (open) |
| test/openclaw-skill-plugin.test.ts | master times out (rc 143); absent on G |
| test/scripts/rust-engine-addon-shards-workflow.test.ts | fails on G; absent on master. In scope only through item 6 (the macOS split) |
| test/agent-register-guards.test.ts | reads the machine's keys; G fixes it at 5.1h-5.1i |
| test/fix-wave-4-integration.test.ts (case X1) | timing flake, 2 of 6 runs fail on G |

## 4. Out of scope

- The re-cut of part 6 and the cut-5.1c runner results (first lane, the trunk owner).
- Sync 10 and every push to `rust-engine/main`.
- The owner_unavailable work and the raw-read widening decision.
- Any merge, any PR to master, any change to G. GBrain Minder lands every PR.
- New shadow features. Product code changes: only plan placement, override texts and pins. A real defect in G goes to the trunk
  owner as a finding with a fail-first repro, not as a fix in this lane.

## 5. Files to read first

1. `docs/handoff/parts-cutter/README.md` (runner sheet, proof point, known red).
2. `docs/handoff/parts-5-9-manifest.md` section 0, "Round p16" (overrides, moves, the rust-engine.yml override, the cutter).
3. `docs/handoff/parts-cutter/overrides.tsv` and `docs/handoff/parts-cutter/generator/` (`p16.py`, `mkmovesin.py`, `LATEMEMBER.md`).
4. `docs/handoff/parts-cutter/fullunit/README.md` on `vorflux/fullunit-driver` (how to run one cut on one arm, and one file alone).
5. In the repository: `CLAUDE.md`, `docs/TESTING.md`, `scripts/postgres-unit-arms.ts`, `.github/workflows/rust-engine.yml`.

Machine rules: never run a repository-wide `bun test` or a full `cargo test -p gbrain-store` (it needs about 83 GB). Run heavy work
under a memory cap (for example `systemd-run --scope -p MemoryMax=9G`). Build cargo with `CARGO_TARGET_DIR` set to one directory per
worktree. Use Bun 1.4.4 or newer, and git 2.51 or newer. Never write or print the environment.

## 6. Report format

Send the trunk owner one message per finished item (READY), and one DONE when all are finished, in this form:

1. TL;DR, then "We learned X. You should do X."
2. For each item of section 1: done or not, the commit SHA on `rust-engine/parts-manifest`, and the evidence: the command, the cut,
   the arm, and `pass/fail` counts.
3. A table of every file in scope: file, cut, verdict (moved, override text, pin, red on G, red on master), the plan change, and the
   result alone after the change.
4. A1 per merged PR after the lane's changes, next to the p16 numbers in section 0. Name any PR over about 15,000 A1.
5. Each slip with a new date, and each decision that needs the trunk lead, lettered, with a recommendation.

Dates (PST): first READY with the 8.7 verdicts by Mon Dec 7, 6:00 PM. All items by Tue Dec 8, 12:00 PM, so p17 can fold them in
by Tue Dec 8, 6:00 PM.
