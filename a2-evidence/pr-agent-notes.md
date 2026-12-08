## Agent notes

### Plan deviation: tests added to `test/engine-swap-failback.test.ts`

The plan (T13, byte bar) said that `test/engine-swap-failback.test.ts` and `test/engine-swap-failback-cli.test.ts`
pass with no change. This branch adds 4 tests to `test/engine-swap-failback.test.ts`. No existing test in that file
changed; the only other edit is the `record.ts` import line, which now also imports `REAL_FS` and `SwapFs`.
`test/engine-swap-failback-cli.test.ts` is unchanged.

The 4 tests cover one stop window that the plan did not name: a failback that stops after the config names the old
engine again and before the record says `switched`. Before the fix, neither engine took writes in that window (the old
primary stays fenced) and both the rerun and `--resume` refused `failback_unavailable`.

- `--resume` after the stop finishes the failback (commit a56d48c1df).
- `--resume` after the stop and a Rust write refuses `failback_mismatch` and gives authority back to Rust (a56d48c1df).
- A plain plan and run after the stop finishes the failback (f75c917a21).
- A plain plan and run after the stop and a Rust write refuses `failback_mismatch` and gives authority back to Rust;
  the next plan and run copy that write (f75c917a21).

The managed T4 stop list in `test/engine-swap-managed-failback-copy.test.ts` gains the same window, for `--resume` and
for a plain rerun. All the new tests fail on the code before 83f7aeb0b2 with "the config names the pglite engine, not
rust" and pass after it. A normal unmanaged failback (no stop) runs the same steps and writes the same records and
progress lines; `test/engine-swap-unmanaged-failback-bytes.test.ts` passes unchanged.

### Guard fix

`persistence-mode-reader-guard` failed at 9ec1176641: `writeModeRecordText` locked the mode record with
`SELECT enabled FROM persistence_brain ... FOR UPDATE`. Commit 09edf71ae4 locks with `SELECT 1 ... FOR UPDATE`. The row
lock is the same and the selected value was never read.

Separate one-line fix: 09edf71ae4 changes the mode-record lock to `SELECT 1 ... FOR UPDATE` (the same row lock); the reader-guard failure it fixes came from ed43401fa8, not from the failback-strand fix.

### Combined fix round after review

See [fix-round-2.md](fix-round-2.md) for the finding map, red-first qualifications, choices and limits.
Regression commits: `87b7487cac`, `2ab826b67e`. Fix commits: `b116948417`, `ed4145e79c`.
The guide follows the revised page references and protocol registration at `c473474e7f`.

The older notes above describe the previous head. The CLI tests and unmanaged-byte tests now inject a read-only SQL export for their stand-in Rust engine. The production CLI uses its native Rust export. No unmanaged output literal changed.

A real Rust journal request now runs in the managed failback serial test. It is admitted and cancelled on Rust before failback; the primary receives the terminal request under the page's primary id.

Verification initially found a missing Postgres lane for the new edge file. The follow-up registers that file in `test/postgres-unit-arms.txt`. The corrected verify result is 111 pass, 0 fail, 1 explicit skip.

The findings share two regression commits and one main fix commit. This differs from the requested one-pair-per-finding granularity. No migration or trigger change was needed. No PR or merge operation ran.
