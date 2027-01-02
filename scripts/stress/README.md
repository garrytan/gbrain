# Stress runner, PR stress gate, READY check and race hunt

`bun run test:stress` runs test files repeatedly on one checkout to prove they
are deterministic. The same runner drives four callers: local runs, the PR
stress gate (`stress-changed-tests`, inside `test-status`), the
[READY check](#ready-check) and the nightly race hunt (`race-hunt`, outside
`test-status`). The CI lanes live in `.github/workflows/stress.yml`, called
from `test.yml` and `ready-check.yml`.

| File | Role |
| --- | --- |
| `scripts/stress/run.ts` | The runner (`bun run test:stress`) |
| `scripts/stress/plan.ts` | Changed files, helper fan-in, profiles, shards, reproduce lines |
| `scripts/stress/gate.ts` | CI planner for every lane |
| `scripts/stress/report.ts`, `text.ts` | CI report and verdict for every lane; they import no package, so the result job installs nothing |
| `scripts/stress/affected.ts` | READY check: orders test files by how closely they relate to a change |
| `scripts/stress/ready.ts`, `merge-head.sh` | READY check: picks the commits, merges the change into master, runs failed files again on master |
| `test/postgres-unit-arms.txt` | The race hunt's file list (shared with `unit-postgres-arms`) |

## Running it locally

```bash
bun run test:stress                                   # files changed versus origin/master, 10 iterations
bun run test:stress test/a.test.ts --iterations 20    # explicit files
bun run test:stress --postgres                        # include PostgreSQL arms and E2E files
bun run test:stress --base <ref> --head <ref>         # the files a commit range touched
bun run test:stress --workers 4                       # four files at a time; database files one per server
bun run test:stress --dry-run                         # print the plan only
```

Without files the runner takes every `test/**/*.test.ts` added or modified
versus the merge base with `origin/master` (renames at the new path,
deletions skipped, working tree and untracked files included), plus direct
importers of changed `test/helpers/` files by the fan-in rule below.
`--postgres` uses the servers in `GBRAIN_STRESS_ADMIN_URL` (separated by commas; each
runs one database file at a time), else a
test-shaped `DATABASE_URL`, else starts `docker-compose.ci.yml`'s
`postgres-1` (the `ci:local` service) under its own compose project and
removes it afterwards.

Every run prints one line per iteration, setup and run time, and for each
failing file a reproduce command plus its context line:

```
FAIL [stress_failure]: test/a.test.ts failed in 2 iteration(s) (first: iteration 7, …)
    bun run test:stress test/a.test.ts --iterations 10 --first-iteration 7 --seed 412207 --postgres
    # sha 1a2b3c4d5e6f, Bun 1.4.2, backend pglite+postgres, profile postgres-arm (database), iteration 7, seed 412213, artifact <run url>
```

The reproduce line is the exact command with the recorded values; database
credentials never appear in it or in any log (`redact()`). The manifest
(`.context/test-stress/stress-manifest.json`) records SHA, Bun version,
backend, profile, iteration, seed and every failure. Exit codes: 0 every file
passed, 1 a failure, 2 a usage or setup error, 130/143 cancelled.

## Execution profiles

| Profile | Files | Command and environment |
| --- | --- | --- |
| `unit` | `*.test.ts` | `bun test --timeout=60000`, `DATABASE_URL` unset |
| `serial` | `*.serial.test.ts` | `bun test --max-concurrency=1 --timeout=120000`, `DATABASE_URL` unset; files run one at a time |
| `slow` | `*.slow.test.ts` | the workflow's pull-request values (`SPECIAL_FILES` in `plan.ts`: export scale at 10,001 pages, the pre-feature executable built for the old-binary suite) |
| `postgres-arm` | a file with a `DATABASE_URL`-gated arm laned by `test/postgres-unit-arms.txt` or a `DATABASE_URL` workflow step, with `--postgres` | `bun --no-env-file test --timeout=120000` with a fresh `DATABASE_URL`: both arms, as in `unit-postgres-arms`. A file whose arm runs only through a `test/e2e/` wrapper (`registerPostgresTests`) runs in its suffix profile and its wrapper is stressed as an `e2e` file |
| `e2e` | `test/e2e/*.test.ts`, with `--postgres` | `bash scripts/run-e2e.sh <file>` with a fresh `DATABASE_URL` |

Paid-provider files (`*.live.test.ts`, `test/live/`,
`scripts/e2e-live-key-only.txt`) are listed as not stressed. A file whose
every test skips on this platform, skips without an unavailable secret
(including a credentialed external-service URL no CI job holds, such as
`GBRAIN_SUPAVISOR_URL`), or
skips without a prerequisite its owning job in `heavy-tests.yml`,
`native-locks.yml` or `macos-validation.yml` installs, or skips without the
PgBouncer fixture (`GBRAIN_PGBOUNCER_URL`) that a workflow step setting
`GBRAIN_CI_REQUIRE_PGBOUNCER` runs it with, is listed as not stressed with that
reason; any other run with zero executed tests fails.

A file that only a helper sample picked may also be switched off here: every
test is recorded as skipped and the file reads a `GBRAIN_TEST_*` or
`GBRAIN_REAL_*` variable that is not set. The run then reports `nothing ran`
for it, not a pass, and stresses the next importer of the same helper in its
place. When the file's iterations are split over shards, each shard needs its
own replacement. If nothing runs in any replacement either, the run fails. A changed test
file, a helper's own test and an importer of a narrow helper get no
replacement: nothing running there is a failure.

## Isolation and receipts

Each database iteration gets its own database, `CREATE DATABASE … TEMPLATE`
from a blank template the run creates once. Names carry a `test` segment
(`gbrain_stress_<pid>_<rand>_i<n>_test`). Every database and container the run
creates is recorded under `.context/test-stress/owned/` and dropped after the
iteration, on Ctrl-C (SIGINT/SIGTERM stop the running file first), and by the
next run when the owning process is gone.

Every iteration writes an executed-test receipt (`<out>/receipts/<file>--i<n>/`:
the receipt, its file list and Bun's JUnit report). The first iteration's
executed tests are the expected set: a later iteration that does not run one
of them is an unexpected skip and fails. A `postgres-arm` iteration whose fresh
database served no transaction fails too (the arm never connected), unless
its test report records every test as skipped and the file's owning job sets
its `GBRAIN_TEST_REQUIRE_*` variable, runs it through `run-with-receipt.sh`
and fails that lane on zero executed tests: that file is not stressed. No other skip rule excuses an arm that never
connected. Each
iteration has a 15-minute wall cap (`GBRAIN_STRESS_ITERATION_TIMEOUT_MS`).
Seeds: iteration `n` exports `GBRAIN_TEST_SEED=<base>+n-1`; the base is
`--seed` or a hash of the commit and file, and `--randomize` passes it to
Bun's test-order randomizer.

## PR stress gate

`stress-changed-tests` runs on every event and always concludes success or
failure: outside `pull_request` and `merge_group` it succeeds with "not a PR
event"; if the changed-file list cannot be computed it fails with the fetch
step. On a pull request every changed test file runs once in Postgres-backed
shards; its 10 iterations are part of the [READY check](#ready-check). A merge
group and a dispatch still run 10.

- **Helper fan-in.** A changed helper with at most 25 direct test importers
  stresses all of them. Above 25 it stresses the helper's own tests and 10
  importers sampled deterministically from the head SHA (the next 10 in that
  order stand by as replacements), and lists the rest;
  their Postgres arms join that night's race hunt. Changed test files are
  never sampled or skipped.
- **Shards.** Work items (a file's iterations, split when ten exceed the
  budget or capped at 3 iterations per shard for files whose full run estimates
  at least 3 minutes, never placing two chunks of one file on the same shard)
  pack into the fewest shards whose measured estimates stay under 12 minutes,
  so the gate finishes about when the other cheap-tier lanes do and stale
  pre-PR weights cannot push a single slow file past the 35-minute job cap. A
  file's estimate is its measured stress iteration
  (restored from CI cache into `.context/shard-weights/stress-iteration-weights.json`
  and updated on master by `scripts/ci-shard-weights.ts`), else its lane weight, else the lane's p95 (the race hunt uses p75;
  an unmeasured `*.slow.test.ts` file is planned at a fixed 120 s):
  a fresh database per iteration can make a stress iteration slower than the
  file's lane run, and a new file has no history. At p75, a new Postgres-arm
  file planned at 41 s an iteration ran 145 s and took its shard past the
  35-minute job timeout (Test run 44139096116).
  GitHub refuses a job matrix over 256 entries, so if the split 12-minute plan
  passes 256 shards the planner first drops the 3-iteration cap at the
  12-minute budget, then re-plans at the old 25-minute budget if still past
  256, and fails the plan job with a named error if even that exceeds 256;
  `max-parallel: 12` keeps a large PR from starving other jobs. Shard jobs
  record results and exit 0 on test failures; the result job decides, so a
  planned iteration without a receipt fails the check as incomplete.
- **Failure.** The result names the file, the earliest failing iteration
  (sorted across shards) and the reproduce line, and says a flaky touched file
  must be root-caused in this PR.
- **Exemptions.** A failure passes only when its file, test name, backend and
  failure signature match an unexpired record in an open `master-red`, `flake`
  or `nightly-red` issue that predates the PR and was opened or labeled by the
  nightly-watch bot or a maintainer (write access). Records live in the issue
  body or in a comment by the bot or a maintainer. Any other failure in that
  file, or a new signature, still fails. A GitHub API failure grants nothing.
  There is no override label. Record format:

  ````
  <!-- gbrain-stress-exemption -->
  ```json
  {"file":"test/a.test.ts","test":"suite > case","backend":"pglite+postgres","signature":"<from the manifest>","owner":"@release-duty","expires":"2026-10-20"}
  ```
  ````

- **Dispatch.** `gh workflow run test.yml -f stress_files="test/a.test.ts test/b.test.ts"`
  or `-f stress_base=<ref> [-f stress_head=<ref>]` runs only the gate,
  labeled diagnostic. Inputs reach the planner through `env:` only; paths must
  match `^test/[\w./-]+\.test\.ts$` and refs must pass `git check-ref-format`
  or be 40-hex SHAs.
- **Summary.** Files stressed, not-stressed files with reasons, touched files
  with an open issue, runner-minutes, and p95 queue and completion time of the
  shard jobs.

## READY check

`ready-check.yml` runs once per pull request, when its owner says it is ready
to land. It is started by hand or by the merge lane, and it is not a required
check: a red run means someone reads it before the change joins a group.

```bash
gh workflow run ready-check.yml -f pull_request=<number> -f head=<full commit>
```

- **What runs.** Every changed test file 10 times, then the test files most
  related to the change once each until they fill 60 minutes of test time
  (`READY_RELATED_BUDGET_MS`), spread over machines of about 12 minutes. The
  full suite still runs before every merge; this finds most of its failures
  before a group is built on the change.
- **Against current master.** The plan job merges the pull request's head into
  the newest master commit (`merge-head.sh`), and every shard applies that
  result. GitHub's own merge
  commit is not used because it can be many hours old. A pull request from a
  fork is refused before any of its code runs.
- **Which files are related** (`affected.ts`). The score adds four signals: how
  few imports away a changed `src/` file is (up to three, less for a module
  that many tests reach), a changed test helper it imports or changed fixture
  it names, rare words it shares with the changed `src/` lines, and file names
  that match. Type-only imports don't count. Of 22 older full-suite failures
  that came back in a second run, 60 minutes would have found 14, 20 minutes 7
  and 240 minutes 17. A failure this check doesn't reach still stops the change
  in the full suite.
- **A broken master.** A file that fails runs once more on the plain master
  commit. The same test failing there doesn't count against the change. New
  files don't run there.
- **Exemptions** work as in the stress gate.

## Race hunt

The scheduled Test run (and `gh workflow run test.yml -f race_hunt=true`, a
diagnostic) runs every file in `test/postgres-unit-arms.txt` 10 times against
Postgres, plus the Postgres-arm and E2E importers of helpers changed on master
since the previous night that the gate sampled out. The planner starts with
6 shards and grows to 12. Planning 36-minute shards leaves room for setup and
slow runners within the 65-minute job timeout. If 10 iterations do not fit,
the planner rotates spare capacity above the 3-iteration floor by day.

If the floor needs more than 12 shards, the planner queues up to 96 shards
in at most 8 waves (`max-parallel: 12`): 3,456 shard-minutes without
increasing concurrency. The listed arms take 74 shards at the 3-iteration
floor without cached weights (about 60 with the nightly's); when the list
outgrows the cap, the slowest files need speeding up or the cap goes up with
this same arithmetic. Listed files take that floor
before helper importers, so a widely imported helper never pushes a listed
arm out. If any files do not fit, the job fails with "race hunt over budget"
and lists the unrun files. A red
prints one `::error` line per failing file with its reproduce command, which
the Test nightly-red issue carries; the response is a repair PR, never a
known-red row.
