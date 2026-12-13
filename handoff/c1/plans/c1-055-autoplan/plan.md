## URGENT, outside this plan

None.

## Implementation plan
Doctor uses SQL to read counters, which Rust refuses. Use the existing Rust checkpoint reader instead. Wrap its results for the existing calculation. This removes the Rust SQL dependency without adding storage or changing SQL engines.

Register the parity file in byte-sorted test/postgres-unit-arms.txt and refresh generated coverage.tsv. Check coverage.test.ts. Require actual completed Rust comparisons, zero terminal refusal classifications, and an explicit TypeError assertion for null records.

1. Add test/engine-parity/c1-carry-doctor-soak.test.ts with actual multi-day nonzero records, out-of-window and wrong-op isolation, empty records and malformed/null behavior, existing checkpoint typed seed and exact SQL spy. Run changed tests by name on PGLite+Rust, PG17+Rust and PG16+Rust; record RED.
2. Update only the reader typing and Rust-only branch in src/core/persistence/soak-counters.ts to call readOpCheckpointRecords and project records to existing counts rows. Leave writer behavior and SQL text untouched. Record GREEN then plain REVERT-RED and restore the fix.
3. One light review round. No PR. Run verify and census at final slice tree if the next proposed slice is not small. Prepare one decision covering the other 11 propagated entries and six false-ok entries, including warn exit/score effects.

