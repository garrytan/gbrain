**Add a parameterized PG16 and PgBouncer topology regression harness and pooled-Postgres operator retirement guide.**

### Added
- Added `scripts/bench/pooled-pg-topology-lib.ts`, `scripts/bench/pooled-pg-topology-regression.ts`, and `test/e2e/pooled-pg-topology-regression.test.ts` to verify multi-process transaction-pooler search, capped direct DDL, isolated indexing workers, streaming vector walks, 5-bucket outcome telemetry parity, zero-40P01 schema replay, and 57014 timeout fallbacks against real PostgreSQL 16 and PgBouncer.
- Added `docs/guides/pooled-postgres-operations.md` covering pooled-Postgres operational health, dual-denominator per-1,000 comparable-search cancellation normalization, search-outcome buckets, and independent per-workaround retirement gates.
