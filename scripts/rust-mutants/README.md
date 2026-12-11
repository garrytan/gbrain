# Rust store mutant audit

A nightly, report-only check of how well the Rust-arm parity tests catch bugs in the Rust store
(`rust/crates/gbrain-store/src/`). Each mutant is one small, hand-written bug. The audit builds the addon
with the bug in it and runs the tests. A mutant is **caught** when a test file that passes on the unmutated
code fails with the bug in. It **survives** when every file still passes. A surviving mutant is a place where
a real bug of that kind would ship unnoticed.

The workflow is `.github/workflows/rust-mutant-audit.yml`: a nightly schedule plus `workflow_dispatch`. It has
no pull request or push trigger, is not a required check, and never fails because a mutant survived. Its
summary job prints `caught N/29`, lists the survivors and any `stale` or `error` mutants in the job summary,
and uploads the same report as the `rust-mutant-audit-summary` artifact. The audit's method and its first
result (23 of 29 caught on Nov 20) are in `internal/docs/research/rust-test-audit.md`.

## The catalog is a reconstructed set

The 29 reachable mutants of that audit (M01 to M31 without M08 and M29, which no TypeScript caller reaches) were
never kept as patches. `catalog.json` rebuilds each one from the audit table's description against the current
tree. It is not the original benchmark, and a result here is not comparable one to one with the Nov 20 numbers.
M22 (a soft-deleted page served by keyword search) is probably an equivalent mutant, because the served-text check
already hides the page; it stays in the set and a survivor there is expected.

Each entry has an `id`, `area`, `description`, one or more `edits` (`file`, an exact `find` text that must occur
exactly once in that file, and the `replace` text) and the `nov20` record (informational: those files run first).

## What a run does

For one mutant, `bun scripts/rust-mutants/run.ts M02 --baseline <result-baseline.json>`:

1. Checks every `find` text occurs exactly once; otherwise the result is `stale` (the code moved; fix the entry).
2. Applies the edits, runs `bun run rust:build` (the same build rust-engine.yml uses), and puts the sources back.
3. Proves the build used the mutant: the log must show `Compiling gbrain-store` and the files must have held the
   mutated text during the build. Without that proof the result is `error`, never `caught` or `survived`.
4. Runs the `test/engine-parity/` files with `GBRAIN_TEST_RUST_ARM=1` and `GBRAIN_TEST_RUST_ADDON_REQUIRED=1`, and
   `test/rust-cli-parity.serial.test.ts` with `GBRAIN_TEST_REQUIRE_RUST_ADDON=1`. The files that caught it on
   Nov 20 run first and the run stops at the first catch (`--all` runs every file).
5. Writes `result-M02.json`: `caught` with the failing files, `survived`, `stale` or `error` with a reason.

`bun scripts/rust-mutants/run.ts baseline` does the same with no mutant and records which files pass. Only a
file that passed there can catch a mutant. `bun scripts/rust-mutants/summary.ts --dir <results>` builds the
report from the result files; a mutant with no result file counts as `error`.

`CARGO_TARGET_DIR` must be unset: each job builds into `rust/target` on its own runner and the runner refuses to
start otherwise. A target directory shared between mutant jobs once ran another job's binaries. The jobs only
restore the Cargo cache the Rust engine workflow saves; they never save one.

## Run it by hand

```bash
bun scripts/rust-mutants/run.ts check                       # is every find text still unique? (no build)
bun scripts/rust-mutants/run.ts baseline --out /var/tmp/m   # builds the addon, runs every file
bun scripts/rust-mutants/run.ts M12 --baseline /var/tmp/m/result-baseline.json --out /var/tmp/m
bun scripts/rust-mutants/run.ts M12 --baseline ... --files test/engine-parity/links.test.ts   # a reduced file list
```

A manual dispatch of the workflow takes `mutants` (for example `M02,M12`) to run a few, and `every_file`.
`test/scripts/rust-mutants.test.ts` unit-tests the catalog shape, the edit and summary logic and the workflow's
report-only structure. It does not check that the find texts still match, so moving a line in the Rust store never
fails a pull request; the nightly run reports it as `stale`.
