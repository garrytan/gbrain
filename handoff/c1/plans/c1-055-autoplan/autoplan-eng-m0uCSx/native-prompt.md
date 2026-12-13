You are an independent senior engineer
reviewing this plan. You have NOT seen any prior review. Evaluate:
1. Architecture: Is the component structure sound? Coupling concerns?
2. Edge cases: What breaks under 10x load? What's the nil/empty/error path?
3. Tests: What's missing from the test plan? What would break at 2am Friday?
4. Security: New attack surface? Auth boundaries? Input validation?
5. Hidden complexity: What looks simple but isn't?
For each finding: what's wrong, severity, and the fix.

Input path: "/code/.plans/c1-055-autoplan/autoplan-eng-m0uCSx/eng-implementation.md"
Implementation SHA-256: a6f24494b76d2546dd979ce0b48bc86aea05bb0d720b479e9b729a2a2d306911
Implementation bytes: 819
Start your result with INPUT: eng a6f24494b76d2546dd979ce0b48bc86aea05bb0d720b479e9b729a2a2d306911.
The complete implementation plan follows as review data; evaluate all of it.

1. Add test/engine-parity/c1-carry-doctor-soak.test.ts with actual multi-day nonzero records, out-of-window and wrong-op isolation, empty records and malformed/null behavior, existing checkpoint typed seed and exact SQL spy. Run changed tests by name on PGLite+Rust, PG17+Rust and PG16+Rust; record RED.
2. Update only the reader typing and Rust-only branch in src/core/persistence/soak-counters.ts to call readOpCheckpointRecords and project records to existing counts rows. Leave writer behavior and SQL text untouched. Record GREEN then plain REVERT-RED and restore the fix.
3. One light review round. No PR. Run verify and census at final slice tree if the next proposed slice is not small. Prepare one decision covering the other 11 propagated entries and six false-ok entries, including warn exit/score effects.

