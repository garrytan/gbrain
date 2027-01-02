# CI event parity

The classification table [docs/TESTING.md](TESTING.md#event-parity) links to.

A red that only a push to master can produce is a red no PR could have
caught. So every event-conditional behavior in the workflows is either
parity (pull requests and merge-queue runs do the same work) or a named
exception whose comment, beside the condition, names the scheduled run that
covers it. A condition with no covering scheduled run defaults to parity;
anything else needs a new scheduled run or a decision recorded beside the
condition. `test/scripts/ci-pr-scope.test.ts` fails on an event-conditional
job or block in a test workflow without that comment, and on a Bun-version
cell excluded on any event. Merge reads the `full-suite` and `e2e-full-suite`
checks ([below](#full-ci-on-pull-requests)), never per-cell matrix names.

## Classification

| Workflow | Condition | Class | Covered by |
| --- | --- | --- | --- |
| `test.yml` | `security-regressions` Bun matrix | Parity: every supported Bun version on every OS, every event, except the macOS cell ([below](#macos-runners)) | — |
| `test.yml` | `security-regressions` macos-26 cell: only on the nightly, or on a dispatch for a release, with the `macos` input or for a pull request labelled `macos-validation` | Named exception ([below](#macos-runners)) | The nightly Test schedule |
| `test.yml` | `changes` native scope (`smoke`/`primary`/`full`) | Named exception | Every push to master and the nightly Test schedule (`full`) |
| `test.yml` | `gitleaks` commit range by event | Parity: each event scans the range it introduces | — |
| `test.yml` | `dependency-audit` blocking scope | Named exception with a rule ([below](#dependency-audit-rule)) | Every push to master and the nightly Test schedule (always blocking) |
| `test.yml` | `export-scale` pages, 10,001 vs 100,001 | Named exception | Every push to master and the nightly Test schedule |
| `test.yml` | `executed-receipts` reads the receipts of `verify` on a pull request, of every lane elsewhere | Named exception ([below](#executed-receipts)) | `executed-receipts-all-lanes` in the same pull-request run |
| `stress.yml` | Stress shards run eight files at a time on a pull-request push, one elsewhere | Named exception | `ready-check.yml` runs them one at a time, 10 times |
| `test.yml`, `stress.yml` | `stress-changed-tests` file set | Named exception: PR-only gate; succeeds with "not a PR event" elsewhere | Push and nightly runs run every file; the nightly race hunt repeats the Postgres arms |
| `test.yml`, `stress.yml` | `stress-changed-tests` iterations: 1 on a pull request, 10 on a merge group and a stress dispatch | Named exception | `ready-check.yml` runs the 10 once, when the change is ready to land |
| `ready-check.yml` | READY check: changed test files 10 times and the 60 test minutes most related to the change once, on the head merged into current master ([docs](../scripts/stress/README.md#ready-check)); dispatch only, not a required check | Named exception | Itself; the full-ci dispatch, every push to master and the nightly Test schedule run every file |
| `test.yml` | `race-hunt` | Named exception: schedule and dispatch only, outside `test-status` | Itself (nightly Test schedule) |
| `e2e.yml` | `order-hunt` | Named exception: schedule and `order_hunt` dispatch only, outside `e2e-status` | Itself (nightly E2E schedule) |
| `test.yml` | `native_only`, `race_hunt`, `stress_*` dispatch inputs; concurrency suffixes | Parity: manual modes and run grouping, never applied to PR, push or schedule events | — |
| `persistence-validation.yml` | Bun matrix of read latency, deployment matrix, unit-lane PostgreSQL arms, soak, crash robot, reconciliation, convergence | Parity: every supported Bun version on every event that runs the lane | — |
| `test.yml`, `persistence-validation.yml` | Cheap tier on pull requests: no unit shards, serial, slow, BrainBench, admin-browser, shared-skills, coverage or `test-status`; of the persistence lanes only the crash robot and convergence, and those and the native cells only when the diff selects them | Named exception ([below](#full-ci-on-pull-requests)) | The full-ci dispatch on the head before merge (merge-train requires `full-suite`), every push to master, the merge queue and the nightly Test schedule |
| `test.yml` | `enumeration-census-tests` on pull requests that aren't doc-only | Named exception ([below](#enumeration-and-census-tests)): pull requests only, an early copy of files the unit shards already run | The full-ci dispatch, every push to master, the merge queue and the nightly Test schedule run every one of these files in the unit shards |
| `e2e.yml` | No `pull_request` trigger | Named exception ([below](#full-ci-on-pull-requests)) | The full-ci dispatch on the head before merge (merge-train requires `e2e-full-suite`), every push to master, the merge queue and the nightly E2E schedule |
| `test.yml` | `unit-suite-gate`: every event; named `unit-suite-not-run` on a pull request that changes more than changelog entries or release stamps and on a scoped dispatch | Named exception ([below](#unit-suite-gate)) | The full-ci dispatch on the head, every push to master, the merge queue and the nightly Test schedule |
| `test.yml` | `fast-pass` and `fast-pass-gate`: a full-profile manual dispatch only; every expensive lane waits for the gate, and `full_after_fast_failure` skips the pass | Named exception ([below](#fast-pass-first)): an early copy of files the unit shards already run, never a reduced suite; pull requests, pushes, the merge queue, the nightly and the diagnostic dispatches start every lane as before | Every push to master, the merge queue and the nightly Test schedule run every file in the unit shards |
| `test.yml`, `e2e.yml` | A push to master skips its full lanes when it reuses a passed full-suite run of its exact tree | Named exception ([below](#master-push-reuse)) | The reused run (same tree, full profile); schedules never reuse |
| `persistence-validation.yml` | `convergence` selected on pull requests by `scripts/ci-convergence-scope.sh` (test.yml `changes`; never by `package.json` alone) | Named exception | Every merge-queue run and every push to master; the nightly cell runs in `convergence-nightly.yml` |
| `openclaw-skill-resolver-bench.yml` | The skill-resolver plugin's labelled-set bench in a real OpenClaw gateway (`scripts/bench/openclaw-skill-resolver-real.ts`), idle and loaded: dispatch only (run by hand after a resolver change), reports numbers and gates nothing | Named exception | Itself (a manual dispatch) |
| `convergence-nightly.yml` | The convergence gate's nightly cell (2,000 pages, 50 ms, 20 kills, run-id seed): schedule and dispatch only, outside `test-status`; the PR cell (200 pages, 10 ms, 6 kills, seed 6650) runs in `persistence-validation.yml` | Named exception | Itself (nightly Convergence schedule) |
| `persistence-validation.yml` | `SOAK_OPERATIONS` 2,500 vs 10,000 | Named exception | Every push to master and the nightly Test schedule |
| `persistence-validation.yml` | Crash robot `--robot-scope=pr` (Postgres lease-bound seams skipped, 820 s PGLite and 620 s Postgres ceilings) vs `full` (1200 s PGLite, 880 s Postgres; [ceilings](#crash-robot-ceilings)); the nightly adds that day's exploration seeds | Named exception | The full-ci dispatch, every push to master (same fixed list, so it may reuse that run) and the nightly Test schedule |
| `native-locks.yml` | `inputs.scope` (OpenClaw, musl, cross-target cells); the Windows console probe on the nightly only; `win32-arm64` and the Windows ACL probe left out of a full-ci dispatch with `windows: skip` | Named exception | Every push to master and the nightly Test schedule (`full`) |
| `native-locks.yml` | darwin-arm64 and darwin-x64 cells and the darwin-x64 heartbeat finalize: on the same runs as the macos-26 cell above; their failure counts only on the nightly | Named exception ([below](#macos-runners)) | The nightly Test schedule |
| `e2e.yml` | Doc-only merge-queue entry selects no E2E file | Named exception | Every push to master (whole corpus) and the nightly E2E schedule |
| `e2e.yml` | Full-corpus coverage lanes and their `e2e-status` checks | Named exception | Nightly E2E schedule (or a `full_corpus` dispatch) |
| `e2e.yml` | `openclaw-skill-resolver` (keyless, real OpenClaw gateway, one cell per OpenClaw version) | Named exception | Nightly E2E schedule (or a `full_corpus` dispatch); `scripts/require-executed-tests.ts` fails an all-skip run |
| `e2e.yml` | Tier 2 (LLM Skills) runs keyed on the nightly only; other events skip it, and `e2e-status` prints "not run: keys withheld" instead of counting it green | Named exception | Nightly E2E schedule (or a `full_corpus` dispatch), keyed; `scripts/require-executed-tests.ts` fails the job when any test skipped or none ran, and each test fails unless the agent called a gbrain MCP tool |
| `heavy-tests.yml` | Label-gated jobs on pull requests | Named exception | Nightly Heavy Tests schedule |
| `heavy-tests.yml` | `grok-door` (label or input only) | Recorded decision: no scheduled run until the `XAI_API_KEY` secret exists | None yet, by decision |
| `heavy-tests.yml` | `opencode-door-canary` | Named exception: schedule-only, non-gating canary | Itself |
| `macos-validation.yml` | Both macOS jobs: nightly, on a dispatch, and on pull requests labelled `macos-validation`; never on a push. `scripts/release-gate.ts` publishes only with a green run on the release's code | Named exception ([below](#macos-runners)) | Nightly macOS validation schedule |
| `apple-helper.yml` | Pull requests and master pushes that touch `apple/**` or the workflow; not a required check | Named exception: the Swift helper is inert files to every other workflow | Every push to master that touches those paths |
| `fix-wave-gate.yml` | Every pull_request_target to master, with no path filter: the outside-contribution decision and the CHANGELOG.md deletion guard, both in `contributor-gate` ([description edits](#description-edits)). | Authoritative base-owned YAML and scripts; candidate objects are data only | No push, merge-queue, schedule or dispatch trigger |
| `scale-tier.yml` | Path- or label-gated 10k on pull requests | Named exception | Nightly Scale tier schedule (10k-50k) |
| `upgrade-matrix.yml` | Pull requests run N-1 and N-50, keyless repo-less cells only, against the head; the full matrix (N-1, N-10, N-50, 30 days, stable × both engines × keys × brain shapes) is schedule and dispatch only, and those refuse any ref but master ([docs](ci-upgrade-matrix.md)) | Named exception | Nightly Upgrade matrix schedule |
| `semgrep.yml` | PR diff scan vs full-tree scan | Named exception | Weekly Semgrep schedule |
| `osv-scanner.yml` | Pull requests scan only on a manifest change | Named exception | Weekly OSV schedule; `dependency-audit` on every PR |
| `nightly-watch.yml` | `workflow_run` event guard | Not a test scope: it files issues from qualifying scheduled and push-to-master runs | — |
| `fix-wave-closeout.yml` | Merge state | Not a test scope: merge-process automation | — |
| `rust-addon-required.yml` | Every pull request to master and every push to master, with no path filter. One job that reports the required check the `master` ruleset still names; it tests nothing | Parity: pull requests and pushes to master run the same file | — |
| `vorflux-notify.yml` | Capy and maintainer comments and reviews, merge or close, and failed full runs on `rust-engine` pull requests from this repository at once; a schedule at :05 and :35 sends everything else on them as one digest | Not a test scope: notifies the agent that owns those pull requests | — |
| `readme-quickstart.yml` | `pull_request` path-scoped to `README.md`, `src/**`, `skills/**`, `templates/**`, `patches/**`, package/Bun/TS config, and quickstart CI scripts/workflow; `push` to `master` and `workflow_dispatch` run unconditionally | Named exception: skips non-runtime docs/test/Rust/changelog/unrelated-workflow PRs | Every push to master and `workflow_dispatch` |
| `harness-check.yml` | `pull_request` only (no workflow-level `paths`/`paths-ignore` because `keyless` is a required check on `master`); same-repo PRs only via job-level `if` (fork heads skip cleanly instead of failing red); an in-job fail-open `scope` step skips the heavy Docker/harness build quickly on non-runtime PRs (docs/Rust/`rust-next`/internal/changelog/test/root-markdown) while still reporting a passing `keyless` check | Named exception: required PR check with in-job non-runtime skip ([below](#harness-check)) | None: pushes to master and schedules do not run it; the pin bump runs its steps by hand on master |
| `full-ci.yml` | `full-ci` label, non-draft same-repository head (`ready_for_review` included); refuses failed cheap-tier heads, skips duplicate active/passed full dispatches, and removes the label once both workflows are dispatched or covered | Not a test scope: dispatches the full profile on the head | — |
| `test.yml`, `tla-spec.yml`, `persistence-validation.yml` | `dynamic-ci` filter (Trunk Dynamic CI) on pull requests; its gated jobs run unless the verdict is exactly `'false'` | Named exception ([below](#trunk-dynamic-ci)): pull requests only | The full-ci dispatch, every push to master, the merge queue and the nightly schedules, which never run the filter |
| `test.yml`, `e2e.yml`, `persistence-validation.yml`, `stress.yml` | Shard-weight cache jobs/steps (`prepare-pg-arms-weights` off pull requests; `save-shard-weights`, `save-pg-arms-weights`, `stress.yml` `result` on `master` pushes and schedules) | Named exception: pull requests restore read-only (and skip pg-arms); `master` pushes (and nightly schedules where scheduled) save updated rolling weights | Every non-reused push to master (and nightly schedules for scheduled workflows) |

## Full CI on pull requests

Every pull-request push runs the cheap tier in Test: `verify`, `typecheck`,
`gitleaks`, the security regressions, the dependency audit, the stress gate
on changed tests, and the GitHub-only lanes the diff selects. The crash robot
and convergence run when `scripts/ci-convergence-scope.sh` selects
persistence or sync paths. The native cells run when
`scripts/ci-native-scope.sh` selects more than `smoke`. No macOS job runs
([below](#macos-runners)). The
`cheap-tier (full suite not run)` check aggregates them
(`scripts/ci-cheap-tier.sh`): a selected lane that skipped fails it, and its
summary says the full suite did not run. E2E does not run on pull requests.

The full suite runs on the exact head before merge, with the same shape as a
push to master: every unit shard, serial, slow, both PostgreSQL arms and the
whole E2E corpus. A maintainer adds the `full-ci` label (a label needs triage
access, so contributors cannot add one). `full-ci.yml` then dispatches Test
and E2E on the head branch and removes the label once both workflows are
dispatched or already covered on that exact head, so a later push does not
start a full run nobody asked for. Draft pull requests are skipped (a draft
carrying `full-ci` dispatches on `ready_for_review`), a failed cheap-tier
`pull_request` Test run on
the head refuses dispatch until it passes, and an already-active (carrying
non-skipped full-profile jobs) or already-passed full-profile `workflow_dispatch`
run on the head skips duplicate dispatch for that workflow (except Test when
`macos-validation` forces a macOS run). A refused or failed dispatch leaves the label on, where it shows.
To gate a later head, add the label again at that head. A head that moved after
the label was added keeps the label, and the push that moved it dispatches and
removes it. A fork's branch is never dispatched. A thread that wants the full suite
earlier, for a risky change, dispatches it itself:
`gh workflow run test.yml --ref <branch> && gh workflow run e2e.yml --ref <branch>`.

merge-train requires the `full-suite` (Test) and `e2e-full-suite` (E2E)
checks to have succeeded on the exact head. Each one succeeds only when its
own run's aggregate did (`test-status`, `e2e-status`). A pull-request run
skips both and names them `full-suite-not-run`, so a cheap green can never
produce either one. Each uploads `full-suite-tree` / `e2e-full-suite-tree`,
a `tree.json` recording the tested tree (`scripts/ci-full-suite-tree.sh`).
Pushes to master, the merge queue and schedules always run the full profile.

## Description edits

A pull request's title or description edit starts no full run and restarts no
check. GitHub counts a required check only from its workflow's newest run: a run
that skips the job blocks the pull request, even when an earlier run passed. So
no workflow with a required check, `contributor-gate` included, starts on an
edit or a label (`test/scripts/ci-text-edit-events.test.ts`). After a pull
request moves to `master` from another base branch, push (or close and reopen
it) to start them. `contributor-gate` alone runs for every base branch, so its
result is there before such a move. It reads the pull request's labels when it
runs, so re-run it after adding or removing `allow-large-doc-deletion`.

## macOS runners

Every macOS job runs once a night on `master`, not before a merge. GitHub gives
this account about five macOS machines, and full runs waited for them: on
2026-11-29 a run's three macOS jobs waited 63 to 69 minutes for a machine and
then ran for 1.5 to 4.5, while every Linux job had finished by minute 18. A bug
that only shows on macOS can therefore reach `master` and show up a day later.

| macOS jobs | Nightly (UTC) |
|---|---|
| `test.yml`: the macos-26 `security-regressions` cell and the darwin `native-locks` cells | 07:23, with the Test schedule |
| `rust-engine.yml`: `Addon and Bun smoke / darwin-arm64` | 07:17 |
| `macos-validation.yml`: `macOS 26 validation` and `macOS 26 typecheck` | 09:41 |

A red nightly opens a `nightly-red` issue
([RELEASING.md](RELEASING.md#nightly-red-issues)). It gets an owner that
morning, who fixes the cause or reverts the change. A frozen machine gets one
re-run of its job.

Pull requests, pushes to `master`, the merge queue and merge trains neither
start these jobs nor wait for them. Before a merge they run only when somebody
asks:

- **Label:** `macos-validation` on a pull request, for a change to macOS-only
  code. It runs `macos-validation.yml` on the pull request, and the Rust cell
  when the change starts `rust-engine.yml` (add the label before the push, or
  re-run the workflow). A full run of the pull request, or of a
  `gbrain-train/*` branch that adds it, runs the Test cells: Test's
  `macos-scope` job reads the label.
- **By hand:** `gh workflow run macos-validation.yml --ref <branch>`, and
  `-f macos=true` on a dispatch of `test.yml` or `rust-engine.yml`.
- **A release:** a dispatch on a `release/*` branch runs them all.
  `scripts/release-gate.ts` publishes only when both jobs of
  `macos-validation.yml` passed on the release's code
  ([RELEASING.md](RELEASING.md#release-ci-gate)).

gstack's pregate asks for no macOS result: no run profile in
`.gstack/pregate.json` names a macOS job, and `local` lets the tests of
`macos-validation.yml/macos-26` run on Linux.

Two path-gated workflows still start a macOS job on a pull request, and neither
is a required check: `apple-helper.yml` (files under `apple/`) and
`rust-next.yml` (files under `rust-next/`).

### win32-arm64 on a dispatch

`win32-arm64` and the Windows ACL probe run on a full-ci dispatch only when the
change can alter platform behavior. Test's `macos-scope` job (named for what it
used to decide) reads the dispatched branch's one open pull request, checks that
its head is the dispatched commit and its base is master, and passes its changed
files to `scripts/ci-macos-scope.sh`, which answers `run` when
`scripts/ci-native-scope.sh` selects the primary native profile, when a file
is an install, platform, process, signal, socket, durability, TLS, proxy,
security or workflow path (the `MACOS_PATHS` pattern), a file the native and
security cells' tests name (imports, mocked modules, spawned helpers), a
`test/helpers/` file those suites or their preloads reach, `bunfig.toml`, or
when the list is empty. A renamed file is judged by its old path as well as its
new one. On a `gbrain-train/*` branch without a pull request, only the pull
requests its name says it adds are judged
(`gbrain-train/u<place>-<pull request>...-<tree>`): the ones in front have runs
of their own. If one of them can't be read, or its head isn't in the commit, the
job diffs `master...$GITHUB_SHA` through the GitHub compare API.

Anything it can't read runs the cell: any other branch without a pull request,
more than one open pull request, a head that isn't the dispatched commit, a pull
request onto another base such as a stacked one, a head that moved while the
list was read, 3,000 or more changed files (300 in a compare), or a failed API
call. Every release runs it, because it changes `package.json`.

The cell is listed under `skippable` with `dispatch: true` in the
`native-locks.yml/native` profile (gstack 1.105.3.0 or newer): when
`macos-scope` leaves it out it prints `GSTACK_SKIP native-locks / win32-arm64 /
Bun <version>`, and `gstack-pregate clear` counts that only when `macos-scope`
passed and the workflows and every file it reads match master. So before it
skips, the job fetches master, compares those files and runs the cell when one
differs. `test/scripts/macos-runner-events.test.ts` evaluates both workflows'
conditions for each event and runs the scope step against a stub `gh`.

## Advisory native cells

The OpenClaw context-engine startup cell of `native-locks.yml`, which flaps
(#6143, GST-3494), reports its own result, but its failure fails neither
`native-locks` nor `test-status` and `full-suite` (job-level
`continue-on-error`). The same holds for darwin-arm64 and darwin-x64, whose
machines freeze or wait a long time for a slot, when a release, the label or an
input starts them. On the nightly the two darwin cells count, so a failure opens
an issue. A red advisory cell still shows on the run: read it before landing a
change to native, lock or OpenClaw code. Every other native cell always gates.
`test/scripts/macos-runner-events.test.ts` checks which cells are advisory.

## Fast pass first

A full-profile manual run of `test.yml` (a `workflow_dispatch`, which is what
`full-ci.yml` dispatches and what a developer sends to offload the suite) starts
with a fast pass. The fast pass is the set of unit files whose mined shard
weight is under 2,000 ms: the same frozen weights the unit shards partition
with, from the run's `shard-weights` artifact
(`scripts/ci-fast-pass.ts`, `FAST_PASS_CUTOFF_MS`). It runs `fast-pass`, 16 jobs
of one shard each on 4 vCPUs, and `fast-pass-gate`, which fails the run when the
fast pass failed or was cancelled. Every expensive lane — the `test` unit
shards, `serial-tests`, `slow-brainbench-e2e`, `brainbench`,
`slow-entity-resolve-perf`, `admin-browser`, `shared-skills-compatibility`,
`persistence-validation` (the PostgreSQL arms) and `native-locks` — has
`fast-pass-gate` in its `needs`, so a red fast pass starts none of them and the run ends red: the gate
fails, those lanes are skipped, and `test-status`, `full-suite` and
`unit-suite-gate` each already treat a skipped or failed need as a failure.

Nothing is skipped. The unit shards still run every file, fast ones included, so
coverage, the executed-test receipts and the required-test checks are unchanged;
the fast pass is an early copy of the same files, and its own receipts are
counted only when it fails (below). Cheap safety lanes — `gitleaks`, `dependency-audit`, `verify`,
`typecheck` — start immediately as they do today, so a type error or a leaked
secret still reports at once.

**Why these files.** In the replay of 58 failed full runs that produced this
design, the unit files under 2 s would have turned 54 of them red using about 2%
of all test time. In the timing run, 4,309 of 7,126 unit files were under 2 s
and made up about 4% of unit time (about 40 minutes of file time).

**Why 16 shards.** About 2,280 s of file time over 16 shards is about 143 s a
shard, plus about 90 s of setup tool — under four minutes of wall clock on the
run's critical path. 8 shards put about 6.3 minutes there; 24 would take it to
about 3.1 minutes for more runner time than the lane is worth.

**What the fast pass does when it cannot tell.** A file the weights do not name
is never fast (a file with no weight is an unknown cost, not a small one). When
the weights are missing or empty, or no file is under the cutoff, the pass runs
nothing, says so in the job summary and lets the full suite proceed.

**When the fast pass fails.** `fast-pass-gate` names the failure in the job
summary: the tests that failed are in the job summary of each `fast pass (N/16)`
job, its log is the `fast-pass-log-N` artifact, and the full suite was not
started. `executed-receipts` then reads the failed shards'
`fast-pass-receipts-N` artifacts, so `ci-manifest.json` names the failing tests
and is marked incomplete. To see every failure in one run instead,
dispatch with the `full_after_fast_failure` input (`gh workflow run test.yml
--ref <branch> -f full_after_fast_failure=true`). It is off by default and skips
`fast-pass` altogether, so the lanes start as they always have; the gate still
runs and reports success because the pass was deliberately skipped.

**When a shard never reached its tests.** A checkout that stalls twice fails its
shard, and because the lanes wait for all 16 shards, that one shard stops the
whole run: it ends red with none of the eight lanes started. Re-run the failed
jobs (`gh run rerun <run> --failed`): GitHub runs that shard again and then
every job that depends on it, so the gate and the lanes start in the next
attempt and the other 15 shards are not repeated.

**Events.** The fast pass and its gate are a full-profile manual dispatch only.
`pull_request` (the cheap tier), `push`, `merge_group`, `schedule` and the
diagnostic dispatches (`native_only`, `race_hunt`, `stress_*`) schedule their
lanes exactly as they do today, and the gate is skipped there, which their
conditions accept. `scripts/ci-fast-pass.ts` and
`test/scripts/ci-fast-pass.test.ts` cover the selection, the no-weights
fallback, and that a failed or cancelled fast pass can never yield a green full
run.

## Unit suite gate

`unit-suite-gate` in `test.yml` is one check with a fixed name (no Bun version
or shard count) that says whether the unit suite, the `test` shards, passed. It
runs on every event (`if: always()`) and fails when the suite failed, was
cancelled, or was skipped with no reason. It passes when the suite passed or
was rightly skipped:

- a push to master that reuses a passed full run of its exact tree
  ([below](#master-push-reuse));
- a pull request that changes only changelog entries (`changelog.d/*.md`,
  `CHANGELOG.md`), or only those plus release stamps: `VERSION` and the ship
  policy's `stamp_files` with every changed line matching a `stamp_patterns`
  line. The `changes` job classifies the pull request's files
  (`bun scripts/ci-unit-suite-gate.ts scope`); a file list it cannot read in
  full, a file without a patch, a rename and any other line count as code, so
  a release PR that also regenerates `src/core/behavior-changes.generated.ts`
  still needs the full-ci dispatch.

On any other pull request, and on a native-only, race-hunt or stress dispatch,
the job is named `unit-suite-not-run` and passes, so it never reports
`unit-suite-gate` for a run that did not judge the suite; the full-ci dispatch
on the head reports it. `test/scripts/unit-suite-gate.test.ts` covers the
scope, the verdict on each event, the CLI on a skipped-suite path and a
failing-suite path, and the job's name expression.

## Enumeration and census tests

Some unit tests fail whenever a change adds a new operation, command, `--flag`,
error code, doctor check or repair kind without updating the list that tracks
it, adds a caller or route that a source census counts, or changes output that
a golden file pins. The cheap tier used to skip them, so
the first full-ci run on a pull request was often where they failed, and each
miss cost another push and another full run.

`enumeration-census-tests` runs them on every pull-request push whose diff
isn't doc-only (the `changes` job classifies the diff with
`scripts/select-e2e.ts --classify-only`; an unreadable diff runs them). It needs
no Postgres. `scripts/ci-census-tests.sh` prints the file list, and the job and
a person checking a branch by hand use the same command:

```bash
bash scripts/ci-census-tests.sh                 # print the files
bash scripts/ci-census-tests.sh --run           # run them all (about 10 minutes on 2 cores)
bash scripts/ci-census-tests.sh --run 1 6       # run shard 1 of 6, as CI does
```

The list holds the source censuses (files marked
`test-reads-source-ok[structural]`), every file that imports
`test/helpers/golden`, the files whose names match the enumeration pattern in
the script, the consumer idle-pass statement bounds
(`test/persistence-consumer-*` files that mention idle), and the tests that read
every file under `src/` or `test/`, named in the script's `WALKERS` list (such
as `test/test-reads-source-smell.test.ts`). It leaves out
`test/e2e/`, serial and slow files, and the migration ledger tests in
`test/setup-migrations.test.ts`, which install fresh local brains. To add a
file, change the script, not the workflow.

The job is six shards on 2-vCPU runners. It is advisory: `cheap-tier`,
`full-suite`, merge-train, the remote pregate and master-push reuse never read
it, and `contributor-gate` stays the only required check. It is gated by Trunk
Dynamic CI like the other cheap-tier jobs ([below](#trunk-dynamic-ci)). Every
full run already runs these files in the unit shards, so nothing is lost when
it doesn't run.

## Master-push reuse

A push to master runs nothing again when its tree equals the tree of a passed,
complete full-suite run of the same workflow (`scripts/ci-reuse.ts`, in Test
`changes` and E2E `prepare-e2e`). The candidate must meet all of these:

- It is a `workflow_dispatch` or `push` run from this repository.
- Its latest attempt completed with success.
- Its single `full-suite` (or `e2e-full-suite`) job succeeded in that attempt.
- Its `tree.json` matches the run (id, attempt, commit, event, workflow,
  profile `full`; an earlier attempt number is accepted only when the latest
  attempt carried over that exact `full-suite` / `e2e-full-suite` job with an
  unchanged `started_at`).
- The recorded tree equals both the push tree and the tree of the run's head.

The push must be a merge commit or a one-parent commit. A merge commit tries the
runs on its merged head first, newest first, then other heads with the same
tree. A one-parent commit (a squashed landing, a hand revert, a direct push) has
no merged head, so its tree alone decides. The heads with that tree are the
heads GitHub names for the commit, each with its parent commits (all parents,
breadth-first up to 40 commits) that still have the tree (a merge of master
that changed no file leaves the full run on the commit before it), and the
heads of recent dispatch and push runs (checked in parallel batches). Every run on
those heads is read, and the newest one decides, as in the
[remote gate](#remote-gate-reuse): if that run failed or is still running, the
push runs in full; a cancelled run, or one that skipped its full job, is passed
over for the next older one. Anything else, an API error or a
partial, cancelled or diagnostic run included, leaves reuse unset, so the push
runs in full. A reusing push skips every full lane and both aggregates, records the
reused run in its summary, and runs the `reused-full-suite` job with the
`reuse.json` artifact. The release gate (`scripts/release-gate.ts`) accepts a
reusing push only with a readable `reuse.json` naming the same workflow, the
push head and a valid source run. It prints the reused run per workflow and
writes `test_reused_run_id` / `e2e_reused_run_id`. Schedules never reuse.

## Release notes only

A pull request that changes nothing but `changelog.d/*.md` may land without the
full-ci dispatch. `bun scripts/release-notes-only.ts --head <sha>` decides, at
landing time:

- It merges the head into current master in memory and lists every path that
  would differ from master, so the whole change counts and not the last push.
  Every path must be a plain-file fragment. A different file, a rename out of
  the folder, a symlink, `changelog.d/README.md`, a conflict or a git error
  prints `FULL_SUITES` (exit 3).
- `behavior-changes.d/` is not a release note: its text is generated into
  `src/core/behavior-changes.generated.ts` and ships.
- The head's tree must equal the merged tree, so its checks read what lands.
- That master must still be master on GitHub, so a checkout that has not fetched
  lately approves nothing (exit 4).
- Every check the master ruleset names, `cheap-tier (full suite not run)` and
  every enumeration and census shard must have succeeded on the head. A
  skipped, running, failed or missing one prints `NOTES_ONLY_NOT_READY`
  (exit 4). Those are the checks that read fragments: `verify` builds the
  notice table from them, and the census tests resolve each `gbrain` command
  they name.

The dependency check runs once more right before the merge, in blocking mode
(`scripts/ci-dependency-audit.sh`). A new advisory needs no code change to
appear, and `dependency-audit` only warns on a pull request that changes no
dependency manifest ([rule](#dependency-audit-rule)).

Nothing is dispatched and nothing is skipped, so there is no green run for
tests that did not execute and [master-push reuse](#master-push-reuse) has
nothing to mistake for a full run. The landing's push to master runs the full
suites on the new tree, and the release gate still needs that run.
`test/scripts/release-notes-only.test.ts` covers both directions.

## Remote-gate reuse

GitHub's full profile is the source of truth for the Ubicloud gate too.
`scripts/pregate-remote-gate.sh`, the run that clears gstack's `remote_gate`
obligation, first asks `bun scripts/ci-reuse.ts --gate` whether the clean
working tree's commit, or another head with the same tree, already passed the
complete full runs of both Test and E2E under the master-push rules above. If
both did, the receipt comes from them: the same `PREGATE_REMOTE: tree= tests=
failed=` line, with the runs' executed test identities as the counts, and no VM
starts. The counts take each job at its newest attempt, so a run whose failed
jobs were re-run counts its whole suite; a ledger that cannot show that is
labelled `attempt N, partial count` on the `[ci-reuse] gate:` line. A ledger an
earlier attempt wrote counts only while its `executed-receipts` job was not re-run
since. A full run
on the tree still in progress is waited for (90 minutes at most, a progress
line every minute), also while the other workflow has no full run on the tree:
full-ci's second dispatch can still appear, and a failure of the run in
progress refuses instead of starting VMs. A passed run on the head whose
executed-test receipt is refused (an unreadable, stale or empty ledger) ends the
wait at once, since no later dispatch of the head is coming; the same refusal on
another head with the same tree keeps waiting for the head's own dispatch, and a
receipt download that failed transiently (no response, a 5xx, a 429, a rate-limit
403, or a refusal from the artifact storage the download redirects to) is read
again on the next poll. Any other 4xx, such as a 403 or an expired artifact's
410, refuses at once. The newest full run on the tree decides,
across the head and every recent head with the same tree, so neither an empty
commit nor an older pass elsewhere skips a newer failure; a failed one refuses
with no receipt. A run that did not run the full job (a diagnostic dispatch, a
push that reused) is skipped. A tree that changes `.github/workflows/test.yml`,
`.github/workflows/e2e.yml`, `scripts/ci-reuse.ts`, `scripts/lib/gh-issue.ts`,
`scripts/ci-full-suite-tree.sh`, `scripts/ci-executed-counts.ts` or `scripts/ci-manifest.ts` (which writes the run's `ci-manifest.json`) relative to `origin/master` never reuses, since its runs would attest to themselves, and the
check runs without the model and database keys, like the gate. Every other case runs the gate: a dirty tree, a commit GitHub
doesn't have, a missing workflow, an API error, or `GBRAIN_PREGATE_REUSE=0`.

Only the identical tree reuses. A head that /ship changed after full-ci has a
new tree, so it needs its own passed full run or gate. A stamp-only difference
reaches the head through gstack's stamp rule (`gstack-pregate clear --receipt`
with the stamp files in `.gstack/ship-policy.json`), never through this check.
Merge still requires `full-suite` and `e2e-full-suite` on the exact head.

### Run evidence for gstack (`gstack-pregate clear --run`)

gstack can take the same GitHub runs as evidence itself, so a slot runs one full
suite per tree instead of a full-ci pass and a gate
([gstack docs/pregate.md#run-evidence](https://github.com/garrytan/gstack/blob/main/docs/pregate.md#run-evidence)).
`gstack-pregate clear --remote pregate.json/remote_gate --run <Test run> --run <E2E run> --allow-repo-commands`
reads each run's `full-suite-tree` / `e2e-full-suite-tree` artifact and accepts the pair
when both passed on pregate.json's tree and their executed files cover the gate's
inventory:

- `tree.json` carries `files` (every test file the run executed, repo-relative)
  and `tests` (its executed tests). `scripts/ci-full-suite-tree.sh` takes them from
  the run's `ci-manifest.json`, and only when that manifest is complete and names
  the same run and commit, from this attempt or an earlier one (a re-run of only
  `full-suite` keeps the earlier attempt's manifest, which counts only when the
  `executed-receipts` job that writes it succeeded; a manifest newer than the
  attempt is refused). Otherwise both are left out with a warning:
  the run still counts for merge, but gstack refuses it (`inventory_uncovered`).
  A push that reused a run has no `full-suite` job, so it is never evidence.
- `tree.json` carries `os`, the runner's OS from `RUNNER_OS` (`Linux` for both
  jobs). A run profile that sets `os` refuses a run whose `tree.json` records a
  different OS or none (`os_mismatch`).
- `bash scripts/pregate-remote-gate.sh --list` prints the inventory: the gate
  command with `--list` (`scripts/ci-ubicloud.ts --list`), the same lanes and
  discovery the gate runs, one file per line. It exits non-zero when the
  inventory fails or is empty (a doc-only tree under `:diff` runs no test file,
  so it clears through the gate as before). It also prints no inventory for a
  tree that changes one of the seven files above, or the inventory's own
  builders `scripts/pregate-remote-gate.sh` and `scripts/ci-ubicloud.ts`,
  relative to `origin/master` (or when there is no `origin/master`, or
  `GBRAIN_PREGATE_REUSE=0`), so
  gstack refuses that tree's own runs (`inventory_failed`) and the gate runs,
  as remote-gate reuse already does. The gate leaves out the keyed-only
  Tier 2 file (`test/e2e/skills.test.ts`): a VM has neither the keys nor
  openclaw, so every test in it would skip. It also leaves out
  `test/e2e/openclaw-skill-resolver-real.test.ts`, which needs the OpenClaw
  CLI and runs only in the full-corpus `openclaw-skill-resolver` job, so a
  labelled head's E2E run never lists it.
- gstack accepts only `push` and `workflow_dispatch` runs whose newest attempt
  succeeded. After "Re-run failed jobs", the failed jobs and the jobs that need
  them (the ledger job that writes the manifest included) run again; the
  manifest counts each job at its newest attempt, so `tree.json` still lists
  every test file, and it names the files that passed only on the re-run in
  `rerun_files`, with the run's `attempts`. A failing test left in the newest
  attempt of any job means `tree.json` has no `files` (`inventory_uncovered`);
  a `tree.json` left from an older attempt is refused too (`artifact_mismatch`).
- The profiles live in `.gstack/pregate.json`: `run_profiles` `test`
  (`test.yml`, job `full-suite`, artifact `full-suite-tree`) and `e2e`
  (`e2e.yml`, job `e2e-full-suite`, artifact `e2e-full-suite-tree`), each
  accepting `workflow_dispatch` and `push` runs from the last 24 hours, and
  `remote_gate_runs` naming both with this inventory command. Both profiles set
  `os` to `Linux`, the OS of the runners that execute these jobs: gstack uses a
  run only when its `tree.json` records that OS, and the final pregate's tests
  stage reuses it only on a machine running the same OS (on macOS or Windows
  that stage runs the selected tests locally; the lane carries below don't
  need it). gstack reads the profiles
  only from `origin/<base>`, so a branch cannot loosen them. gstack accepts
  these keys from 1.91.377.0 on.

<a id="ship-lanes"></a>
### /ship lanes and CI carry

CI's full run is the one full test run. gstack 1.94.0.0 and newer carry a /ship
test lane from a passed full-ci run at the exact, clean tree instead of running
it again (`LANE: <label> carried run=<id>/<attempt> tests_ran=<n>`), through
`ship_lanes_from` in `.gstack/pregate.json`. gstack matches the lane's command
byte for byte, so pass these commands to /ship as `--lane <label>=<command>`
exactly as written:

| Lane | Exact command | Run profiles | Inventory lanes |
|---|---|---|---|
| `unit` | `bun run test` | `test` | `unit,serial` |
| `serial` | `bun run test:serial` | `test` | `serial` |
| `slow` | `bun run test:slow` | `test` | `slow` |
| `e2e` | `bun run test:e2e` | `test`, `e2e` | `e2e` |

A lane carries only when every one of these holds:

- The newest Test (`full-suite`) run at HEAD passed, and for `e2e` the newest
  E2E (`e2e-full-suite`) run too (Test is named because the reconciliation
  job runs two `test/e2e/` files). gstack refuses a newer red or running run on
  HEAD, a run older than 24 hours, and a working tree that is not HEAD's
  committed tree.
- Every file the lane runs is in the runs' `tree.json`. The inventory is
  `GBRAIN_PREGATE_GATE_CMD='bun run ci:ubicloud' bash scripts/pregate-remote-gate.sh --list --lanes <lanes>`,
  the same lists the full Ubicloud gate runs. Like the remote gate's own
  inventory, it refuses (exit 1, no list) on a tree that changes the CI reuse
  files or the inventory builders, so such a tree's runs never carry its lanes
  ([remote-gate reuse](#remote-gate-reuse)).
- The `e2e` inventory leaves out `test/e2e/skills.test.ts`, which needs
  provider keys and openclaw. full-ci runs neither, so the file never runs
  there. Run it by name when your change touches it.

`bun run verify` and `bun run typecheck` don't carry: `tree.json` records test
files only, so no inventory can show that CI ran them. They take about a minute
locally. pregate's guards, secrets and sealed checks always run.

To check a lane before /ship does, at the pushed head:
`~/.claude/skills/gstack/bin/gstack-ci-carry find --base master --command 'bun run test' --allow-repo-commands`.

## Dependency-audit rule

`dependency-audit` blocks on pushes, schedules, manual runs and pull requests
or merge-queue entries that change a dependency manifest or carry the
`dependency-audit` label, and on every `release/*` pull request, where the job
also runs the OSV scan; on other pull requests a new upstream advisory is a
warning, so one published advisory cannot turn every open PR red at once.
The red it produces lands on master instead, and is handled like any other:
a push-to-master red opens the Test `master-red` issue, a scheduled red the
`nightly-red` issue. The repair PR bumps, overrides, patches or removes the
dependency. When no fix exists, an ignore entry needs Garry's approval and an
expiry date.

When an approved exception is active, ignore entries live in
`admin/osv-scanner.toml` and apply to `admin/bun.lock` only; the root lockfile
has none. OSV-Scanner reads the file for that lockfile and stops ignoring an
entry after its `ignoreUntil` date, and `scripts/ci-dependency-audit.sh` passes
each id to the admin `bun audit` until that date, then reports
`audit_ignore_expired`, which blocks like an advisory. No ignore entries are
currently active (GHSA-fc5q-39xc-vjpf was withdrawn upstream on 2026-11-18).

## Downloaded history

`fetch-depth: 0` downloads every branch with every old file, which took about
two minutes in December 2026. The Semgrep check starts from a one-commit checkout
and fetches only its own branch's commits, without file contents
(`--filter=blob:none`); git downloads the few files the scan compares.
On a pull request gitleaks and the stress plan do the same with the base and
the head commit, in about two to seven seconds; with every branch the checkout
took 70 seconds. On other events gitleaks takes every branch and tag without
file contents, because a push to `master` scans back to the last release tag.
It then downloads the contents of the commit range it scans in one request. A
download that fails fails the job before the scan.

A fetch from GitHub sometimes stops moving data. Every workflow that runs on
the Ubicloud runners sets `GIT_HTTP_LOW_SPEED_LIMIT` and
`GIT_HTTP_LOW_SPEED_TIME`, so git ends a fetch that stays under 1,000 bytes a
second for 40 seconds, and `actions/checkout` tries again (three times in a
step). If the whole step fails, the job waits a minute and checks out again
into a new folder. The fetches after the checkout try twice.
`test/scripts/checkout-stall-workflow.test.ts` holds every workflow to this.

## Crash robot ceilings

Every crash-robot run executes one fixed schedule list (`scripts/persistence/robot-driver.ts`
`ROBOT_RANDOM_SEEDS`), so a master push can reuse a passed run of its tree. `--robot-seconds`
is a ceiling, not a budget: a run past it fails with `over_budget` instead of covering less.
Each cell writes its elapsed time as a share of its ceiling to the job summary, so drift
shows long before a run fails.

The Bun 1.4.0 rows in the tables below were measured before the floor moved to
Bun 1.4.4 (#7644); that cell no longer runs.

The tables were measured at two runs in flight on 4 vCPUs (`ROBOT_CONCURRENCY`). Since
GST-4399 the PGLite cell runs four at a time on ubicloud-standard-8
(`--robot-concurrency=4`): it ran 651 s plus its 115 s replay at two, the longest lane of
a full Test run. The plan is fixed before any crash runs, so the width changes only the
wall clock; the ceilings are unchanged.

Measured on ubicloud-standard-4, full scope, run 39996381819:

| Cell | Wall | Cross-boundary crashes | Process faults | 8 random seeds |
|---|---|---|---|---|
| pglite / Bun 1.4.0 | 724 s | 89 runs, 494 s | 67 s | 128 s |
| pglite / Bun 1.4.4 | 880 s | 89 runs, 618 s | 72 s | 157 s |
| postgres / Bun 1.4.0 | 1,290 s | 27 runs, 884 s | 188 s | 190 s |
| postgres / Bun 1.4.4 | 967 s | 27 runs, 767 s | 68 s | 100 s |

- **PGLite, 1200 s.** The slowest cell ran 880 s. The nightly's two exploration seeds
  add about 45 s, and the slower cells in the previous week's manifests project to
  about 985 s. 1200 s is that projection plus about 20%.
- **Postgres, 880 s.** Before #7454 the slowest cell ran 1,290 s, including one 128 s wait
  for a dead owner's effect-claim lease, under an 1800 s ceiling. Since #7454 releases that
  claim early, measured on master with a full-scope dispatch (run 40062601017):

  | Cell | Wall | Cross-boundary crashes | Process faults | 8 random seeds |
  |---|---|---|---|---|
  | postgres / Bun 1.4.0 | 391 s | 27 runs | 4 runs | no lease wait |
  | postgres / Bun 1.4.4 | 679 s | 27 runs | 4 runs, one 127 s | no lease wait |

  The 679 s cell includes one 127 s `pooler_disconnect` process fault on
  `overlapping_slugs_two_sources` (2.4 s in the other cell). 880 s is the slowest cell plus
  about 30%; the nightly's two exploration seeds (about 15–20 s each on Postgres) fit inside
  that margin.
- **Two runs at a time (#8036).** A full Postgres run went 899 s against 880 s on a
  pull request that doesn't touch persistence (run 41087538943). Across the 13 full-scope Postgres
  cells on ubicloud-standard-4 from 2026-10-30, wall time ranged from 379 s to 899 s with the same
  54 runs. Two things varied: runner speed (the runs other than the two waiting faults took
  342 s to 769 s), and whether `pooler_disconnect` waited out a 2-minute effect-claim lease
  (125–132 s in 8 of the 13 cells, 2–8 s in the rest). One run at a time adds both waits to the wall
  clock in full. Since #8036 the driver runs `ROBOT_CONCURRENCY` (2) runs at a time. Each run
  still owns its database, scratch root and home. Every fault is drawn before any crash runs, so
  the runs, the faults and the manifest order are the same as one at a time (unit-tested, and
  identical in all four local manifests below). The process faults start first, so their waits
  overlap the crash runs.

  | Measurement | One at a time | Two at a time |
  |---|---|---|
  | Local postgres, 4 vCPU, full scope | 423 s | 258 s (each run about 15% slower) |
  | Local pglite, 4 vCPU, full scope | 699 s | 418 s (each run about 20% slower) |
  | Slowest CI cell (run 41087538943) | 899 s measured | 528 s predicted |

  The prediction replays that cell's 54 measured run times, slowed by 15%, through two lanes. The
  same model predicts 250 s for the local cell, which measured 258 s. The ceilings are unchanged,
  so the slowest cell observed now uses about 60% of 880 s.
- **Pull requests, 820 s PGLite and 620 s Postgres.** Scope `pr` crashes each seam once
  and skips the Postgres lease-bound seams. PGLite measured 510 s and 427 s (run
  40003479271), then 529 s and 474 s (run 40018836178); 820 s is the slowest plus about 30%.
  A Postgres crash run takes about 10 s. Before #7454 it took about 130 s when the killed
  process held an effect claim, because recovery waited out that claim's 2-minute lease;
  since #7454 a dead owner's effect claim is released early, so no cell waits on a lease.
  Measured on master after #7454 (run 40059909892, two attempts):

  | Attempt | Cell | Time |
  |---|---|---|
  | 1 | postgres / Bun 1.4.0 | 357 s |
  | 1 | postgres / Bun 1.4.4 | 367 s |
  | 2 | postgres / Bun 1.4.0 | 475 s |
  | 2 | postgres / Bun 1.4.4 | 362 s |

  620 s is the slowest plus about 30%. The cells before #7454 ran 567 to 785 s with one to
  three lease waits, under a 1020 s ceiling.

## Cost of parity

The Bun 1.4.0 cells below were dropped when the floor moved to Bun 1.4.4
(#7644); the figures are the measurements from before that change.

Measured from the 15 latest green pull-request Test runs before parity (job
start to finish, PR parameters): the Bun 1.4.0 twins add 14 cells per
`pull_request` run, 55.9 runner-minutes in total: 233 Ubicloud vCPU-minutes
(the two unit-lane PostgreSQL arm shards, 19.8 minutes, are the largest share)
and 2.4 GitHub-hosted minutes (macOS 0.9, Windows 1.5). At the week's 713
completed PR runs that is about 40,000 runner-minutes a week. Wall time does
not grow on an idle pool: on the 10 latest push runs, which already run both
versions, the 1.4.0 cells finished between 2.6 minutes before and 2.1 minutes
after every other job (median 0.1 minutes before), and the PR critical path
stays the unit `test` shards (median 13.9 minutes). A `merge_group` run uses
the same profile and costs the same per run; the merge queue is inert, so it
adds nothing today. If the added median PR wall time exceeds 15 minutes over
a week, the agent on release duty records it on the CI health issue.

## Executed receipts

`executed-receipts` is a required, report-only check: it puts every lane's test
receipts into one table and fails only when its own programs do. It waits for
every lane it reads, so on a pull request its result came after the slowest lane
(a median of seven minutes), although no lane's result changes it. Every
required check answers within 120 seconds of the push, so on a pull request:

- `executed-receipts` is the job `pull-request-receipts`. It runs the same two
  programs on the receipts of `verify`, the required job that writes some. It
  starts with the run and asks the API when `verify` has ended, because a machine
  asked for only then comes 5 to 20 seconds later.
- The full ledger still runs and still uploads `executed-identities` and
  `ci-manifest`, under the name `executed-receipts-all-lanes`.

On every other event the full ledger has the name `executed-receipts` and
`pull-request-receipts` is skipped under its own name, so a skipped job never
carries the required name.

## Required checks in 120 seconds

Nothing was taken out of a required check to make it faster. Measured from the
push, as medians over the pull requests of 2027-01-01: `keyless` 636 seconds,
`executed-receipts` 424, the stress result 292 and `verify` 187. What changed:

- `verify` runs its guards, the bytecode comparison, the bash 3.2 parser and the
  stock `age` files side by side on 16 cores. Each part has its own log in the
  step, and any part that fails fails the job. The comparison builds and runs its
  two binaries side by side, each in its own folder.
- The stress gate waits for no other job, starts Postgres beside the checkout and
  runs eight test files at a time, each on its own Postgres server: transaction
  ids, roles and sessions belong to the whole server. A file that
  `scripts/serial-files.tsv` calls `exclusive` runs alone after the others. One
  file longer than about 55 seconds still keeps the check above 120 seconds;
  the shard's log prints the seconds of each file.
- `gitleaks` fetches only the pull request's own history
  ([above](#downloaded-history)).

## Harness check

`.github/workflows/harness-check.yml` runs on same-repo pull requests to master (skipping fork heads cleanly via job-level `if`, while retaining the in-step fork refusal as defense-in-depth), on a 16-core Ubicloud machine ([runner capacity](TESTING.md#ci-runner-capacity)) with a 45-minute limit. Because `keyless` is a required status check in the `master` branch ruleset, `on.pull_request` carries no `paths` or `paths-ignore` filter (which would deadlock non-runtime PRs waiting forever for a check that never triggers); instead, an in-job fail-open `scope` step checks the PR's changed files via the GitHub API and skips the heavy Docker/harness build cleanly when every changed file (including rename origins) matches non-runtime paths (`docs/**`, `rust/**`, `rust-next/**`, `internal/**`, `changelog.d/**`, `behavior-changes.d/**`, `test/**`, `tests/**`, `spec/**`, `benchmarks/**`, `recipes/**`, root `*.md`, `llms.txt`, `llms-full.txt`), failing open to the full build on any API error, truncation, concurrent head/base change, non-master base ref, or non-PR event. Beside that step, one started before it fetches, side by side, the pull request's head commit, the commit `HARNESS_EVALS_PIN` names from [g-harness-evals](https://github.com/garrytan/g-harness-evals) (one commit deep, without its published results and repository tasks) and the two public base images those Dockerfiles name. The build step waits for those fetches, fails with them, and builds the gbrain image with harness-evals' `scripts/build-gbrain-image.sh --target keyword-keyless`. That target holds gbrain at this commit (compiled once, run everywhere), four keyless PGLite brains (`dev`, `heldout`, `dev-company` and `dev-member` over the messy-company-v1 corpus) and the install bundle from `gbrain skillpack scaffold`, `compile-context` and `gbrain setup`. The two company brains come from harness-evals' quick stages: one `gbrain sync --all` after every source is added, and tokens created with their grant; the pages and grants are the same as in the brains it counts with. The five brains this check doesn't ask (`heldout-company`, `heldout-member`, `dev-member-acl` `--access rules`, `dev-labelled`, and `dev-company-labelled` `--labels readers`) are left out behind fail-closed missing-brain guards; their coverage stays on the full `--target keyword` runs and gbrain's own access-rules and labels suites. `scripts/gbrain-check.ts --no-build` then runs its keyless rungs against that image, all at once and each on its own copy of the brain: the fake harness through harness-evals' real runner and its world's gbrain tap, one trial on the starter surface, one on the verbs surface, one with the gbrain-docs bundle mounted, one on the company brain under scope `sources` with two members, one that saves and reads back on a member's own brain, plus a direct probe of the company brain that calls search, query, recall and list_pages for each member under that member's `source_ids` (15 members, 479 calls, 2,340 rows over 28 sources, 36 assertions passed, 0 failed, 1 pin diff, 0 cross-scope in run 53275806769). It gates on cross-scope isolation and guard integrity: the job fails when the count of pages or rows returned outside a member's grant is not zero, when a missing-brain guard error fires under `--target keyword-keyless`, when the scoped probe or scoped trial did not run, or when no `check.json` was written (the image did not build or the check did not finish); every other failed assertion of gbrain-check (a tool count off harness-evals' pin, a missing search tool or verb, a retrieval that misses the known dev page, an install bundle or view digest, the Hermes context, the installer's brain-first block or per-turn hook files) is a `::warning::` in the job log and a line in the job summary, so a pull request that changes the tool list or the install output is told and not blocked. It reads no secret and no model key, and runs no paid trial (the metering proxy runs with placeholder keys the fake harness never uses); nothing it fetches or builds goes into this repository's Actions cache. A pull request from a fork skips cleanly before the job starts via the job-level `if` (while the in-step fork refusal remains as defense-in-depth): the image build fetches the commit from this repository, where a fork's commit does not exist. The artifact `harness-check-keyless` holds `summary.md`, `keyless/check.json` (every assertion and the evidence behind it, including `evidence.scoped` the gate reads) and `trials.jsonl`; never a trial's state or a token file.

`keyless` is required, so it has to answer within 120 seconds of the push. Measured on 2027-01-02 from push to result: 93 and 111 s on `ubicloud-premium-16` since the fetches start before the changed paths are read, 110 and 125 s before; 116 s on `ubicloud-standard-16`, 121 to 126 s on `ubicloud-premium-8`; one thing after another on `ubicloud-standard-2` it took 516 to 739 s over the last 30 green runs. On 16 premium cores compiling gbrain takes about 12 s, the company brain 35 s, writing the image 4 s and the check 18 s; the step log prints the time at which each part ended.

**Bumping the harness-evals pin.** The pin is one line in the workflow, `HARNESS_EVALS_PIN`, and it must be a commit on g-harness-evals `main`. To move it, read the new head with `git ls-remote https://github.com/garrytan/g-harness-evals refs/heads/main`, run the workflow's steps once by hand against master with the new pin (clone at the pin, `bun install --frozen-lockfile`, `scripts/build-gbrain-image.sh --gbrain "$SHA" --target keyword-keyless --tag "harness-eval/gbrain:check-${SHA::12}-keyless"`, `bun scripts/gbrain-check.ts --gbrain "$SHA" --image "harness-eval/gbrain:check-${SHA::12}-keyless" --no-build`, then the gate step's shell), and read its last lines (`gate passed` and the warning count). Then change the line and open the bump as its own pull request, so the first run under the new pin is on a commit whose gbrain did not change. A pin diff reported as a warning after a deliberate gbrain change is fixed on the harness-evals side (its `gbrain/pin.json`), and the bump that follows picks it up.

## Trunk Dynamic CI

Trunk Dynamic CI (private beta; [docs](https://docs.trunk.io/ci/dynamic-ci)) decides per pull-request push which jobs still need to run, from this repository's own CI history. A `dynamic-ci` job in `test.yml`, `tla-spec.yml` and the reusable `persistence-validation.yml` runs `trunk-io/dynamic-ci` (pinned to v1, v0.1.13) with the `TRUNK_API_TOKEN` repository secret and writes one output per gated job. The step has `continue-on-error: true` and a 3-minute step timeout inside the job's 5, so a failed or hung Trunk call leaves the outputs empty and the check green instead of red on the head (a lost runner still fails the job).

- **Gated jobs.** `test.yml`: `security-regressions` (including the Windows and macOS cells), `native-locks` and the pull-request-only `enumeration-census-tests` ([above](#enumeration-and-census-tests)). `test.yml`'s `dynamic-ci` job depends on `changes` (sequencing `dynamic-ci` and its gated jobs after `changes` on pull requests) and omits `native-locks` from `job-keys` whenever `changes.outputs.native-scope == 'smoke'` (when `changes` already skips `native-locks` on the pull request), so Trunk is not asked about `native-locks` when `changes` skips it; `native-locks` keeps its output and `!= 'false'` gate so its own `changes` condition decides smoke pull requests, while `native-scope != 'smoke'` passes `native-locks` to Trunk unchanged and the other two gated `test.yml` keys remain unconditionally in `job-keys`. `persistence-validation.yml`: `crash-robot` and `convergence`, each on its own verdict, so the crash robot's flakes never decide whether convergence runs; `test.yml` calls it ungated and passes `TRUNK_API_TOKEN` in, and its five full-profile lanes, which never run on a pull request, are not asked about. `tla-spec.yml`: `tla` (`tla-nightly` is not gated; master pushes and the nightly run still run `tla`). The `test.yml` jobs were chosen from the seven days before 2026-11-04 as the pull-request jobs that take minutes and nearly always pass; `tla` because a replay of pull requests from 11-06 to 11-16 found it nearly always passing where Trunk would have skipped it. `harness-check.yml`'s `keyless` stays ungated: it runs only on pull requests and no push, schedule or full-ci dispatch runs it, so under enforcement a `false` verdict would remove the only run of the cross-scope check for that head. `changes`, `gitleaks`, `dependency-audit`, `verify`, `typecheck`, `semgrep`, `scale-tier.yml` and the aggregates are not gated. Neither is `stress-changed-tests` since 2027-01-02: its check is required within 120 seconds, waiting for a verdict cost 45 of them, and no full run repeats changed tests, so a skip would have removed that check for the push.
- **Form.** A gated job lists `dynamic-ci` in `needs` and its `if` is `!cancelled() && needs.dynamic-ci.outputs.<job key> != 'false'`, or starts with that and ` &&`, followed by `needs.<other>.result == 'success'` for every other job it needs and then its original condition. `!cancelled()` keeps a skipped or failed filter from skipping the job, `!= 'false'` makes an empty output (no token, a Trunk outage, no verdict yet) run it, and the `result == 'success'` checks keep what the implicit `success()` did before.
- **Events.** The filter's `if` is `github.event_name == 'pull_request'`. On a push, merge-queue entry, schedule or dispatch (the full-ci run) it is skipped, every output is empty, and every gated job runs exactly as before (`enumeration-census-tests` runs only on pull requests anyway), so `full-suite`, `e2e-full-suite` and the ci-reuse evidence are unchanged. Inside the reusable `persistence-validation.yml`, `github.event_name` is the caller's, so the same holds there. `e2e.yml` has no pull-request trigger and no filter.
- **Token.** A pull request from a fork gets no repository secrets, so its filter has no token: v0.1.13 (since v0.1.12) says so in the log and sets every output to `true`, and every gated job runs. That is the "Input required and not supplied: token" fail-open the 2026-11-17 replay counted on red pull-request runs (v0.1.7 left the outputs empty); every sampled one came from a fork. On a non-2xx API response, v0.1.13 also appends Trunk's error message to the fail-open reason and documents that `token` takes a Trunk API key with the `Generate Dynamic CI plans` permission. A reusable workflow gets no secret its caller does not pass, so each caller of `persistence-validation.yml` passes `TRUNK_API_TOKEN` and grants `pull-requests: read`; without them the filter would fail open on every run and Trunk would never learn. A failed job inside a called workflow fails the whole call, so that filter job also carries job-level `continue-on-error: true`: a lost runner or a job timeout there leaves the cheap tier green, as it does for `test.yml`'s filter.
- **Modes.** A repository starts in Learning mode: Trunk records a verdict for every gated job and skips nothing. Enforcement is the Mode dropdown in the repository's row on the Dynamic CI settings page in the Trunk web app (app.trunk.io), not this file; Learning mode can also enforce only for listed engineers or labels (the Allow list column). Under enforcement `cheap-tier` accepts a gated lane that skipped only when its verdict was exactly `'false'` and `changes` succeeded (`scripts/ci-cheap-tier.sh`). Before enforcing, weigh one gap. (`scale-tier.yml` no longer carries a `dynamic-ci` filter because `scale` was pinned to always run in Trunk, making the filter a no-op on every PR.) Trunk learns false skips from its own merge queue; gbrain's backstop is the full-ci dispatch, which skips the filter, so a gated lane that a pull request skipped and full-ci then failed never reaches Trunk as a false skip. Pin a job to run on the Configuration tab when a gap matters.
- **Guard.** `scripts/check-dynamic-ci.ts` (in `bun run verify`) fails when a filter job can run on another event, sits in a workflow with neither a pull-request trigger nor `workflow_call`, is not SHA-pinned, lacks `continue-on-error: true` or a step timeout below the job's, has an empty or duplicate `job-keys` entry, exports outputs that differ from its static `job-keys` or from the branch union of a conditional `${{ <cond> && '<keys>' || '<keys>' }}` `job-keys`, or uses a conditional `job-keys` with unbalanced quotes or parentheses, a top-level `||` before `&&`, an empty branch, or a `needs.<dep>` / `needs.<dep>.outputs.<name>` reference missing from the filter's `needs` or `<dep>`'s `outputs`; when a gated job's `if` lacks the form above or has a top-level `||` after it; when a merge or release aggregate is gated; and when a filter job in a reusable workflow lacks job-level `continue-on-error: true`, the workflow does not declare an optional `TRUNK_API_TOKEN` secret, or a caller does not pass it or explicitly grant `pull-requests: read`.
