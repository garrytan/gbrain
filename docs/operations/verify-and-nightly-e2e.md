# Verify scheduling and the nightly E2E report

How `bun run verify` schedules its checks, which compiler
`typecheck` runs and what it needs, and how the nightly full-corpus E2E report tells a cancelled run from
a failed one. Test tiers and the rest of CI live in [TESTING.md](../TESTING.md).

## Verify solo checks

`scripts/run-verify-parallel.sh` runs `CHECKS` through a worker pool sized to
the CPU count, heaviest first, then runs each `SOLO_CHECKS` entry alone after
the pool has drained. A solo check is one that enforces its own wall-clock
budget: today only `check:guard-self-test` (30 s, `BUDGET_SECONDS` in
`scripts/guard-self-test.sh`). Inside the pool that budget measured the
neighbours instead of the guards: `typecheck`, two `bun build --compile`
checks and the admin build each use more than one core, so the self-test
(15-19 s alone on a Ubicloud standard-2 or standard-8) reached 31 s on the
8-vCPU verify runner and 32 s on macOS 26.

Add a new check as one line in the right block of `CHECKS`. It blocks unless it
is also in `SHOWN_CHECKS` ([when](../ci-guards.md#shown-checks)). Add to
`SOLO_CHECKS` only a check that times itself. The 120 s per-check cap
(`GBRAIN_VERIFY_TIMEOUT`) applies to both phases.

Every run writes `outcomes.tsv` in the log directory with each check's
outcome and wall seconds, and the summary line names the five slowest checks,
so an overrun shows whether the check or its neighbours grew.

## Typecheck compiler and memory

`bun run typecheck` runs TypeScript 7, the native compiler, from the
devDependency `typescript-7` (`npm:typescript@7.1.2`). The package holds a small
Node launcher; the compiler itself is a program in one of its optional
`@typescript/typescript-<os>-<cpu>` packages, and neither runs anything at
install. `typescript` stays on 5.x, because the guard scripts and tests that
read our source use the programming interface that TypeScript 7 doesn't have.
Update the two separately.

Measured on 4 cores with memory limited to 7 GB, 2026-12-23 (about 7,350 files):

| Check | TypeScript 7.1.2 | TypeScript 5.9.3 |
|---|---|---|
| From scratch | 24-38 s, 6.2 GB resident | 262 s, 11.0 GB resident (no limit) |
| Nothing changed | 11 s, 3.4 GB | not measured |
| After a change to the `BrainEngine` type | 40 s, 6.0 GB | not measured |

So the whole check fits on an 8 GB machine, but with little room for another
heavy job next to it. The native program isn't subject to Node's heap limit, so
`--max-old-space-size` does nothing. `--checkers 1` saves only about 0.8 GB. If
memory grows, read `--extendedDiagnostics` to find what grew the program.

## macOS typecheck cap

The macOS 26 validation job (`macos-validation.yml`) runs every verify
check, typecheck included, with `GBRAIN_VERIFY_TIMEOUT: '240'`. A cold tsc
takes 110-142 s alone on the 3-core arm64 runner (no swap, memory 57-76%
free) and 121-167 s inside verify, past the 120 s per-check cap that every
other runner keeps. 240 s is about 1.4x the slowest measured run. A day-old
incremental cache does not help: one edit to a widely imported file costs a
124 s recheck. `test/scripts/run-verify-parallel.test.ts` pins that only this
workflow sets `GBRAIN_VERIFY_TIMEOUT` and that `test.yml`'s Linux verify job
keeps the 120 s default. If a check passes 240 s here, find what grew before
raising it again.

## Full-corpus report states

`coverage-full-report` in `.github/workflows/e2e.yml` first runs
`scripts/classify-full-e2e-shards.ts`, which reads this run attempt's six
`coverage-full-e2e` jobs and their check-run annotations:

| Shards | Report | Job | Next step |
|---|---|---|---|
| All succeeded | Merges, renders and gates the full corpus | per gates | none |
| Every unfinished shard carries GitHub's run-cancel annotation (`Canceling since a higher priority waiting request …` or `The run was canceled by …`) | `Full E2E shards cancelled` warning and step summary; no coverage | success | `gh workflow run e2e.yml --ref master -f full_corpus=true`, or wait for the next schedule |
| A shard failed, hit its `timeout-minutes`, or the evidence cannot be read | `Full E2E shards failed` error | failure | `gh run view <run-id> --log-failed`, fix the shard, `gh run rerun <run-id> --failed` |

The workflow cannot decide this from expressions. `cancelled()` reads false in
an `always()` job that starts after the run was cancelled, and a shard that
hits `timeout-minutes` also reports `cancelled` through `needs`. Unreadable
evidence is a failure, never a cancellation on a guess.

Scheduled E2E runs use their own `-nightly` concurrency group, as `test.yml`
does, so a push to master does not cancel the nightly full corpus.

## Changelog

- 2026-12-23: `typecheck` runs TypeScript 7.1.2; the heap ceiling is gone.
- 2026-10-05: created (green master wave, lane C): solo verify phase,
  typecheck heap ceiling, full-corpus shard classification, macOS typecheck
  skip (#6040, #6056).

## Evals in the unit lane

`check:eval-chronicle` and `check:eval-canary` are not in the `bun run verify`
battery. Their test-file twins, `test/eval-chronicle.test.ts` and
`test/eval-canary.test.ts`, run the identical evals in the unit matrix, and
CI's verify job and unit matrix always run together. The package scripts stay
for on-demand runs, so a local caller who runs only `verify` gets neither eval.

