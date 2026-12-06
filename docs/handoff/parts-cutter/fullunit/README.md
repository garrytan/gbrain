# Full unit per cut

These scripts run one arm of CI's test lanes on one cut of the parts 5-9 plan, the way CI shards it. The arm is PGLite (the 64 unit shards), Rust (the same shards with the Rust parity arm) or Postgres (CI's two PostgreSQL lanes). Then they run each failing file alone, on the same arm, on four trees:

- the cut;
- the cut with the merged head's copy of that file;
- the merged head (G);
- master.

The gate for part 5's first PR uses them. On plan p16, cut 5.1c is the only proof point for the 5.1a-5.1c PR, on all 3 arms (coordinator ruling, Sun Dec 6): 5.1a and 5.1b are commits inside that PR and are not green alone. The runner commands are in [the p16 runner sheet](#plan-p16-runner-sheet).

## Exact command

The machine needs Bun 1.4.4 or newer, a Rust toolchain and Python 3. Memory sets FU_P × FU_J: one shard's bun reached 9.8 GB of RSS here, so allow about 10 GB per shard at once (FU_P=3 on a 30 GB machine). A shard that the kernel kills for memory runs only part of its files; run.sh finds it (`xargs: bun: terminated by signal 9` in the shard log) and runs it again alone. Use a full clone, not a partial one: cut.ts reads blobs of both plan commits.

```bash
git clone https://github.com/garrytan/gbrain gbrain-fu && cd gbrain-fu
git checkout vorflux/fullunit-driver
git fetch origin master rust-engine/main vorflux/part5-1-review-fixes rust-engine/parts-manifest   # the plan's override texts are files there
bun install --frozen-lockfile                                  # cut.ts needs node_modules/typescript here
sudo npm rm -g bun 2>/dev/null; sudo rm -f /usr/bin/bun        # trap 2: no bun in /usr/bin or /bin
# trap 4: when `git --version` is older than 2.51, build one and set FU_GIT_DIR (see below)
FU_OUT=$PWD/../fu-out FU_TARGET=/var/tmp/trunk-target \
  bash docs/handoff/parts-cutter/fullunit/main.sh 5.1c 5.1f    # or: .../run.sh <cut> for one cut
```

Results go to `$FU_OUT/<cut>/`:

- `summary.txt` gives the suite totals and the number of failing files.
- `failing.tsv` lists each failing file and its count of failing tests. A file that fails to load (bun prints `# Unhandled error between tests` and no `(fail)` line) counts as one failing test. The parse check accepts a count between the shards' fail total and fail plus errors, because bun counts a load error under `errors` and on some files also as a fail.
- `verdicts.tsv` has one row per failing file: `cut=`, `gcopy=`, `G=` and `master=`. Each value is `rc/pass/fail`, `absent`, or `-`.
- `shards/<i>.log` holds the raw shard output.

A cut is green when `failing.tsv` is empty.

How to read a `verdicts.tsv` row:
- `cut=0/...`: the file fails in the shards but passes alone. It is sensitive to load, not broken by the cut. For example, test/write-gate-perf.slow.test.ts failed 2 tests in shard 1 under a load of about 15 on 8 cores, then gave 6/0 alone on all three trees.
- The cut fails, G and master pass: the cut caused it.
- The cut, G and master all fail: the cause is the machine or the trunk. Look at the traps below first.
- `gcopy`: the cut run with the merged head's copy of the test file. `-` means it did not run: the file passed alone on the cut, or the two copies are the same.

## Settings

Each setting is an environment variable with a default.

| Variable | Default | What it sets |
|---|---|---|
| `FU_REPO` | the clone these scripts are in | the repository that holds the plan's commits |
| `FU_PLAN` | `../cut-plan.json` | the cut plan (p15: sha1 starts `dbd2951e87`) |
| `FU_OUT` | `<clone>/../fu-out` | results, cut worktrees, compare worktrees |
| `FU_TARGET` | `/var/tmp/trunk-target` | cargo target root; each build uses `$FU_TARGET/fullunit-<cut>` |
| `FU_SHARDS` / `FU_P` | 64 / nproc÷4 | `scripts/test-shard.sh <i> 64`; shards at once per cut |
| `FU_J` | 1 | cuts at once in main.sh |
| `FU_CUTS` | the 8 end cuts | the cuts main.sh runs when no argument is given |
| `FU_COMPARE` | 1 | set to 0 to skip the G and master reruns |
| `FU_NODE_MODULES` | unset | link this node_modules instead of running `bun install` in each tree |
| `FU_TMP` | `/tmp` | TMPDIR for every test process (anything else fails trap 3's check) |
| `FU_GIT_DIR` | unset | a directory with a newer git, put first on PATH |
| `FU_SOLO_P` | `FU_P` | failing files rerun alone at once (each slot runs its files one at a time) |
| `FU_SHARD_LIST` | all | for example `"1 2"`: a smoke run of those shards only (E2E shards on the Postgres arm) |
| `FU_ARM` | `pglite` | `pglite`, `rust` or `postgres` (see Arms) |
| `FU_PG_URLS` | unset | Postgres arm: one pgvector test server URL per worker, space-separated |
| `FU_PG_E2E_SHARDS` | 8 | Postgres arm: `SHARD=i/<n>` for scripts/run-e2e.sh |
| `FU_PG_ARMS_SHARD` | `1 1` | Postgres arm: `n m` runs one shard of scripts/postgres-unit-arms.ts (smoke runs) |
| `FU_COMMIT_CUT` | 1 | commit the cut inside its own detached worktree (never a branch, never pushed), so HEAD equals the tree |

## Arms

The cut, the named additions, the addon and the compare trees are the same for every arm. Only the test lanes change.

- `FU_ARM=pglite` (default): `scripts/test-shard.sh <i> 64` for each shard, with DATABASE_URL unset. This is CI's unit lane.
- `FU_ARM=rust`: the same 64 shards with `GBRAIN_TEST_RUST_ARM=1`. Every `test/engine-parity/` file then adds its Rust arm (docs/TESTING.md, "Rust parity arm"). The addon is the one run.sh builds from the cut's own rust/ tree, in rust/target/addon/, where the tests look. With the flag set and no addon, a parity file fails; it does not skip.
- `FU_ARM=postgres`: CI's two PostgreSQL lanes, in place of the unit shards:
  1. the E2E lane, `SHARD=<i>/<FU_PG_E2E_SHARDS> bash scripts/run-e2e.sh` with `DATABASE_URL` set to one server, one shard per server at a time;
  2. the unit-lane PostgreSQL arms, `bun scripts/postgres-unit-arms.ts run 1 1` with `GBRAIN_ARM_DATABASE_URLS="$FU_PG_URLS"` (one worker per server; persistence-validation's `unit-postgres-arms` job).

  Both lanes and each solo rerun set `GBRAIN_TEST_ALLOW_DATABASE_URL=1`. run.sh drops and creates each database before each lane and before each file it reruns alone (`pgreset.ts`, `DROP DATABASE ... WITH (FORCE)`). Each URL must name its own server, because tests create roles, which are server-wide. The database name must hold `test` (the E2E guard, `test/helpers/db-guard.ts`), and the user must be a superuser. Solo reruns run at most one file per server.

  A file that fails in a Postgres lane without a `(fail)` line (run-e2e.sh prints `FAILED: <name>.test.ts`, the unit arms print `::error file=<path>::`) is added to failing.tsv with 0 fails, so it reruns alone. An E2E file reruns through `scripts/run-e2e.sh <file>`, as in its lane; other files rerun with `bun test`.

  Smokes on 5.1c, plan fa62a8ed7d: rust arm shard 47, 1108 pass / 0 fail; postgres arm E2E shard 1/40 and unit-arms shard 1/40, 623 pass / 0 fail / 3 skip. The failing-file path was checked on cut 6.8 (unit arm, 4 failing files rerun alone) and with synthetic Postgres logs.

Get the servers with Docker (the image CI uses):

```bash
for k in 1 2 3; do docker run -d --name fu-pg$k -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=gbrain_test -p 127.0.0.1:544$k:5432 pgvector/pgvector:pg16; done
export FU_PG_URLS="postgresql://postgres:postgres@127.0.0.1:5441/gbrain_test postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test postgresql://postgres:postgres@127.0.0.1:5443/gbrain_test"
# afterwards: docker rm -f fu-pg1 fu-pg2 fu-pg3
```

## Plan p16 runner sheet

Plan p16 (`../cut-plan.json`, sha1 starts fa62a8ed7d) adds override texts: one path can have several texts, each from a named cut on, and the latest at or before the cut wins. The texts are files on `rust-engine/parts-manifest` under `docs/handoff/parts-cutter/overrides/`, so fetch that branch first; run.sh stops with that hint when a text's blob is missing. `../cut.ts` is the cutter that reads them.

Three runners, one arm each, all on cut 5.1c. Each starts from the "Exact command" setup above (full clone, this branch, the fetch, `bun install`, no bun in /usr/bin, git 2.51 or newer), then:

| runner | arm | command |
|---|---|---|
| 1 | PGLite | `FU_ARM=pglite FU_P=6 FU_OUT=$PWD/../fu-out bash docs/handoff/parts-cutter/fullunit/run.sh 5.1c` |
| 2 | Rust | `FU_ARM=rust FU_P=6 FU_OUT=$PWD/../fu-out bash docs/handoff/parts-cutter/fullunit/run.sh 5.1c` |
| 3 | Postgres | start 3 servers as in Arms, then `FU_ARM=postgres FU_PG_URLS="..." FU_OUT=$PWD/../fu-out bash docs/handoff/parts-cutter/fullunit/run.sh 5.1c` |

FU_P=6 needs about 60 GB of memory (about 10 GB per shard at once); use FU_P=3 on a 30 GB machine. Keep TMPDIR=/tmp (do not set FU_TMP). Each run builds the addon from the cut's rust/ tree once (about 10 minutes with a cold cargo cache).

Known red, not caused by the cut: measured on the full unit run of cut 5.10 (plan p15) and on the 5.1c proof files (plan p16). Each one also fails on master or on the merged head:

| file | cause |
|---|---|
| test/agent-register-guards.test.ts | an environment-name check that reads the machine's keys; the merged head fixes it at 5.1h-5.1i |
| test/doctor-content-golden.test.ts, test/doctor-hot-checks-golden.test.ts | TMPDIR other than /tmp (trap 3) |
| test/effect-git-secret-gate.test.ts, test/sync-partial-clone-2331.test.ts | git older than 2.51 (trap 4) |
| test/setup-codex-bare-path.test.ts | a bun in /usr/bin (trap 2) or the cli-spawn PATH drop (trap 1) |
| test/skill-resolver-module-graph.test.ts | fails on master and on the merged head too (open) |
| test/openclaw-skill-plugin.test.ts | master times out (rc 143); absent on the merged head |
| test/scripts/rust-engine-addon-shards-workflow.test.ts | fails on the merged head; absent on master |

On the Postgres arm, the doctor goldens pass only with TMPDIR=/tmp (used_bytes moves with the path length).

## What run.sh does

1. **Cut the tree.** cut.ts writes the cut and runs its blob check. Every copied file must hash to its source blob.
2. **Apply the named additions** in `additions.tsv`. These are part 5's hand fixes that the plan cannot make from the merged head's text.
   - On 5.1a-5.1c, addb2fe8c0 is applied: the `seeded: true` line at src/shadow/child.ts:246 and the seeding hunks of test/rust-engine-private-reads.test.ts. Without them that file is 51/20; with them it is 71/0.
   - 4fb868192f is checked, not applied. On plan p15 the cut already carries its change in the cut's own form, because the typed member tables land with their members. Four markers prove it is there. A literal apply would conflict.
3. **Install packages** with `bun install --frozen-lockfile`.
4. **Build the napi addon from this cut's own rust/ tree.** The build is cached by a hash of the Rust sources, so cuts with the same Rust share one build. The cache is checked inside that hash's lock, so two cuts that run at once build it once. The addon goes to `rust/target/addon/`.
5. **Run the arm's lanes** under a clean environment: no DATABASE_URL, and no addon, arm or signing overrides, except the arm's own settings (see Arms).
6. **Rerun each failing file alone** on the four trees listed at the top, `FU_SOLO_P` files at once. The gcopy run puts the merged head's test file into the slot's own copy of the cut tree (`$FU_OUT/w-<cut>-gc<k>`, made fresh each run and removed after), never into the cut tree itself. A killed run cannot leave G's copy in the cut.

## Machine traps

The scripts check for each trap before they start. Each `FU_ALLOW_*` variable makes a run go on anyway. The listed file then fails because of the machine, not the cut.

1. **cli-spawn drops the PATH entry that holds ~/.bun/bin.** test/helpers/cli-spawn.ts drops every PATH entry that holds a gbrain binary from outside the repo. `bun install -g gbrain` puts one in ~/.bun/bin, next to bun itself. Spawned children then lose that bun and find an older one. In our case that was /usr/bin/bun 1.3.14, which stops with "GBrain requires Bun 1.4.4 or newer", so `gbrain setup codex` exits 1 in test/setup-codex-bare-path.test.ts.
   - Fix (automatic): env.sh links the real bun alone into `$FU_OUT/bin`, puts that directory first on PATH, and drops every PATH entry that holds gbrain or bun.
2. **/usr/bin/bun breaks setup-codex-bare-path.** The test runs Codex entries under the bare PATH `/usr/bin:/bin` and asserts that no bun is there. npm's global bun links /usr/bin/bun, so the file fails on every tree.
   - Fix: run `sudo npm rm -g bun` or `sudo rm /usr/bin/bun` before the run.
   - Measured on the merged head: 4/4 with no fix, 4/4 with fix 1 only, 8/0 with both fixes.
3. **A TMPDIR other than /tmp breaks four files.** doctor-content-golden and doctor-hot-checks-golden compare used_bytes with a capture made under /tmp. used_bytes moves 6 bytes for each character of TMPDIR length: a 21-character TMPDIR gives +102 and a 10-character one gives +36. A different 4-character directory fixes the goldens but not path redaction, which knows /tmp: under /fut, test/doctor-remote-parity.test.ts and test/owner-refusal.test.ts fail on every tree (master: 1/1 and 4/1 under /fut, 2/0 and 5/0 under /tmp).
   - Fix: keep the default, TMPDIR=/tmp. Do not set FU_TMP.
4. **Git older than 2.51 breaks two files.** effect-git-secret-gate needs `git maintenance run --detach`. sync-partial-clone-2331 needs newer partial-clone behaviour.
   - Measured on the merged head: git 2.43.0 gives 28/1 and 10/2; git 2.51.0 gives 29/0 and 12/0.
   - Fix: install a newer git, or build one and set `FU_GIT_DIR`:

```bash
curl -fsSLO https://mirrors.edge.kernel.org/pub/software/scm/git/git-2.51.0.tar.xz && tar xf git-2.51.0.tar.xz
make -C git-2.51.0 -j8 prefix=$PWD/git-inst NO_GETTEXT=1 NO_TCLTK=1 NO_PERL=1 NO_PYTHON=1 all install
export FU_GIT_DIR=$PWD/git-inst/bin
```

CI runs all six of these files in its unit shards (`scripts/test-shard.sh`). This README does not check whether the CI runners avoid each trap.

## Rules

- The scripts never push, never delete branches and never commit to a branch. The only commit is the cut's own, inside its detached worktree.
- They make detached worktrees under `$FU_OUT`. Remove them with `git worktree remove --force <dir>`, then `git worktree prune`.
- Kill a run by its process group only.
