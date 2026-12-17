**Replace wall-clock expiry literals in tests with deterministic clocks, dynamically discover E2E tables for truncation, and emit structured JSON performance receipts from the entity-card latency suite.**

### Fixed
- Replaced hardcoded calendar expiry literals in wake, mailbox, credential status, facade atomicity, and harness setup tests with relative offsets or values derived from injected fixed clocks, and added a static AST guard (`check:test-expiry-clocks`) wired into `verify` to catch newly introduced unguarded expiry dates.
- Replaced the hand-maintained `ALL_TABLES` array in `test/e2e/helpers.ts` with dynamic `pg_tables` discovery in the `public` schema while preserving migration metadata ledgers, singleton rows, and sequences, backed by a Postgres E2E invariant test.
- Emitted atomic JSON latency receipts (`entity-card-perf-p99.json`) from `test/entity-card-perf.slow.test.ts` covering p50, p95, and p99 latencies, sample counts, per-attempt best-of-3 numbers, thresholds, and pass/fail status for both entity recall and context pack gates whenever a receipt directory is configured.
