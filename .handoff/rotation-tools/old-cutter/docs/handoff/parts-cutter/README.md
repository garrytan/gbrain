# Parts cutter: plan p16.3

This directory holds the plan that cuts the merged Rust trunk head into the part 5-9 PRs, and the tool that makes each cut.

- `cut-plan.json`: plan p16.3 (sha1 starts d014f93c42). It places every unit and file of the merged head in one cut. p16.3 is plan p16 (sha1 fa62a8ed7d) plus override texts of `src/core/persistence/bounded-reads.ts` at 5.1c, 5.1e, 5.1g, 5.1h, 5.4, 5.8, 5.10 and 6.5 (rounds p16.1 and p16.2), plus the round p16.3 texts of generated files, goldens and tests that count or probe what a cut changed, and seven doc and fixture placement moves (manifest section 0, round p16.3). `generator/p16_1.py`, `generator/p16_2.py` then `generator/p16_3.py` (with `generator/p16_3-regen.tsv`) apply them to plan p16.
- `count-check.tsv`, `countcheck.ts`, `countcheck.test.ts`: the count check. `cut.ts <id> --out <dir> --count-check` (or `CUT_COUNT_CHECK=1`) runs every row in the written tree: the generators' `--check` modes, `bun run regen:all --check`, the contract goldens and the tests that count what a cut changes (exit 7 on a failed row). `db` rows run only with `COUNT_CHECK_DATABASE_URL` set to a throwaway test database. Logs go to `$COUNT_CHECK_LOGS` (default /var/tmp/count-check/<tree name>).
- `boundedlist.ts`, `boundedlist.test.ts`, `bounded-allow.tsv`: the bounded-list check. `cut.ts <id|all> --bounded-check` runs it alone; every `cut.ts --out` run runs it after the blob check (exit 6 on findings; `CUT_BOUNDED_CHECK=0` skips it). A cut fails when its own src code calls an engine member that the merged head's bounded-reads.ts lists in a bounded set and the cut's copy does not.
- `cut.ts`: the cutter. It writes one cut's tree and checks that every copied file hashes to its source blob.
- `overrides.tsv` and `overrides/<cut>/<path>.blob`: override texts. One path can carry several texts, each from a named cut on. The latest text at or before the cut wins, and a `null` entry ends the override. An override can name a path that is otherwise master's, and it wins over a rebuilt hub file. Each `.blob` file holds the exact text, so its git blob hash is the hash in `overrides.tsv`. The `.blob` suffix keeps `bun test` from finding the test texts.
- `moves-p16.tsv`: the unit and file moves of plan p16. `generator/p16.py` rebuilds the plan from plan p15 and these inputs.
- `authored/`: text written for the plan, not copied from the merged head. Each PR body flags it for review.
- `../parts-5-9-manifest.md`: the manifest. Section 0, "Round p16", lists the moves, the override texts, A1 per PR and the proof.

The full-unit driver is on the branch `vorflux/fullunit-driver`, in `docs/handoff/parts-cutter/fullunit/`. Its copies of `cut.ts` and `cut-plan.json` are plan p16's; runs already started on plan p16 keep it, and the p16.3 rows explain their reds. Read its README before a run.

## Proof point for the 5.1a-5.1c PR

Cut 5.1c is the only proof point for the 5.1a-5.1c PR. It must pass on all three arms below.

5.1a and 5.1b stay as commits inside the PR, and they are not green alone. At 5.1a, 36 of the 71 proof files fail:

- in about 24 files, master's old text of a test runs against 5.1a source;
- the catalog and migration goldens hold the 5.1c state;
- some hub tests need 5.1c units.

5.1b's tree is the same as 5.1a's. The PR body says this, so a reader knows that only the final head is proven and that a bisect can stop on a red commit.

## Three runners, one arm each, all on cut 5.1c

Each runner needs:

- a full clone of the repository;
- the branch `vorflux/fullunit-driver`, checked out;
- `git fetch origin rust-engine/parts-manifest`, so the override blobs are present (run.sh stops with this hint when one is missing);
- `bun install`, with Bun 1.4.4 or newer, and no bun in /usr/bin;
- git 2.51 or newer;
- a Rust toolchain, because run.sh builds the napi addon from the cut's own `rust/` tree (about 10 minutes with a cold cargo cache).

Keep TMPDIR=/tmp. FU_P=6 needs about 60 GB of memory; use FU_P=3 on a 30 GB machine.

| runner | arm | what it runs | command |
|---|---|---|---|
| 1 | PGLite | the 64 unit shards, DATABASE_URL unset | `FU_ARM=pglite FU_P=6 FU_OUT=$PWD/../fu-out bash docs/handoff/parts-cutter/fullunit/run.sh 5.1c` |
| 2 | Rust | the 64 unit shards with `GBRAIN_TEST_RUST_ARM=1` and the addon built from the cut | `FU_ARM=rust FU_P=6 FU_OUT=$PWD/../fu-out bash docs/handoff/parts-cutter/fullunit/run.sh 5.1c` |
| 3 | Postgres | the E2E lane and the unit-lane PostgreSQL arms | `FU_ARM=postgres FU_PG_URLS="<url1> <url2> <url3>" FU_OUT=$PWD/../fu-out bash docs/handoff/parts-cutter/fullunit/run.sh 5.1c` |

Without the driver, the lanes are these commands in the cut tree:

- PGLite: `bash scripts/test-shard.sh <i> 64` for i = 1..64, with DATABASE_URL unset.
- Rust: `GBRAIN_TEST_RUST_ARM=1 bash scripts/test-shard.sh <i> 64` for i = 1..64. With the flag set and no addon in `rust/target/addon/`, a parity file fails; it does not skip.
- Postgres:
  1. `GBRAIN_TEST_ALLOW_DATABASE_URL=1 DATABASE_URL=<url> SHARD=<i>/8 bash scripts/run-e2e.sh` for i = 1..8, one shard per server at a time;
  2. `GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_ARM_DATABASE_URLS="<url1> <url2>" bun scripts/postgres-unit-arms.ts run 1 1`.

### How the Postgres runner gets a database

Start one PostgreSQL server per worker with the image CI uses:

```bash
for k in 1 2 3; do docker run -d --name fu-pg$k -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=gbrain_test -p 127.0.0.1:544$k:5432 pgvector/pgvector:pg16; done
export FU_PG_URLS="postgresql://postgres:postgres@127.0.0.1:5441/gbrain_test postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test postgresql://postgres:postgres@127.0.0.1:5443/gbrain_test"
# afterwards: docker rm -f fu-pg1 fu-pg2 fu-pg3
```

Set only `FU_PG_URLS`: a space-separated list, one URL per server. The driver then sets the test variables itself:

- `DATABASE_URL` to one server for each E2E shard and each solo rerun;
- `GBRAIN_ARM_DATABASE_URLS` to the whole list for the unit-lane arms;
- `GBRAIN_TEST_ALLOW_DATABASE_URL=1`, because the test preload refuses an ambient DATABASE_URL without it.

Rules for the URLs:

- Each URL must name its own server, because the tests create roles and roles are server-wide.
- The database name must hold `test` (the guard in `test/helpers/db-guard.ts`).
- The user must be a superuser. The driver drops and creates each database before each lane and before each file it reruns alone.

## Known red, not caused by the cut

Measured on the full unit run of cut 5.10 (plan p15) and on the 5.1c proof files (plan p16). Each file also fails on master or on the merged head.

| file | cause |
|---|---|
| test/agent-register-guards.test.ts | an environment-name check that reads the machine's keys; the merged head fixes it at 5.1h-5.1i |
| test/doctor-content-golden.test.ts, test/doctor-hot-checks-golden.test.ts | a TMPDIR other than /tmp moves used_bytes |
| test/effect-git-secret-gate.test.ts, test/sync-partial-clone-2331.test.ts | git older than 2.51 |
| test/setup-codex-bare-path.test.ts | a bun in /usr/bin, or the cli-spawn PATH drop |
| test/skill-resolver-module-graph.test.ts | fails on master and on the merged head too (open) |
| test/openclaw-skill-plugin.test.ts | master times out (rc 143); absent on the merged head |
| test/scripts/rust-engine-addon-shards-workflow.test.ts | fails on the merged head; absent on master |

On the Postgres arm, the doctor goldens pass only with TMPDIR=/tmp.

test/fix-wave-4-integration.test.ts (case X1) is a timing flake: it also fails 2 of 6 runs on the merged head.

## Text for the 5.1a-5.1c PR body

> Only the final commit of this PR (cut 5.1c) is proven: the full unit suite on PGLite, the Rust parity arm with the addon built from this commit, and the PostgreSQL lanes. The intermediate commits (5.1a, 5.1b) are not green alone, so a bisect can stop on a red commit inside this PR. Authored text, not copied from the merged head, is flagged below for review: the deletePurgedFacts, deletePurgedTakes, listPendingSegmentedProjections and selectProjectionWindowJobs smokes, and the write-fence anchor section in docs/guides/engine-swap.md.
