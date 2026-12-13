<!-- /autoplan restore point: "/code/.plans/c1-055-autoplan/restore.md" -->
# Doctor checkpoint counter read

## ELI5
Doctor opens a fresh Rust brain, then stops when it reads maintenance counters through SQL. Rust already has a typed read for the same checkpoint records. This slice sends only the Rust reader through that existing read. SQL engines keep the exact current statement and parameters. Tests first prove failure, then success, then failure after a plain revert. This slice does not make all of doctor work. The owner approved this precise slice in EMBER-c1-055, so do not ask for the same approval again.

## Before → after
The counter reader refuses on Rust. After this slice it reads the same completed_keys first elements through readOpCheckpointRecords and keeps its existing aggregation and malformed-record behavior.

## Why it matters
This removes the first uncaught doctor capability failure without inventing zero counters or changing SQL engines.

## What caused this work
Fresh isolated Rust doctor exits 1 and falls back to filesystem checks. Fresh PGLite doctor exits 0. The owner explicitly approved only the bounded counter read.

## Big decisions
Use an existing served and classified member. No new member, rust/ edit, member-access.ts edit, merge, PR or external communication. Target 8–15 production lines. Preserve SQL byte-for-byte and use no new masks. Other doctor failures require a separate DECISION after this slice is green.

## Implementation plan
Doctor uses SQL to read counters, which Rust refuses. Use the existing Rust checkpoint reader instead. Wrap its results for the existing calculation. This removes the Rust SQL dependency without adding storage or changing SQL engines.

Register the parity file in byte-sorted test/postgres-unit-arms.txt and refresh generated coverage.tsv. Check coverage.test.ts. Require actual completed Rust comparisons, zero terminal refusal classifications, and an explicit TypeError assertion for null records.

1. Add test/engine-parity/c1-carry-doctor-soak.test.ts with actual multi-day nonzero records, out-of-window and wrong-op isolation, empty records and malformed/null behavior, existing checkpoint typed seed and exact SQL spy. Run changed tests by name on PGLite+Rust, PG17+Rust and PG16+Rust; record RED.
2. Update only the reader typing and Rust-only branch in src/core/persistence/soak-counters.ts to call readOpCheckpointRecords and project records to existing counts rows. Leave writer behavior and SQL text untouched. Record GREEN then plain REVERT-RED and restore the fix.
3. One light review round. No PR. Run verify and census at final slice tree if the next proposed slice is not small. Prepare one decision covering the other 11 propagated entries and six false-ok entries, including warn exit/score effects.

## Review record
Pending the real lean engineering review. Existing owner approval covers only this exact bounded slice; no second-slice implementation is authorized.

## Test plan
Compare exact returned counter objects, without masks. Preserve first-element JSON semantics including failures on null; do not normalize malformed records into zeros. Assert typed read receives exact operation/day fingerprints and raw SQL never runs on Rust. Keep SQL statement and params exact. Preserve all existing tests and inherited full-gate failures.
