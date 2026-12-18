**Wired the pooled-Postgres topology regression suite into real transaction-mode PgBouncer CI and isolated standalone benchmark state.**

### Added
- Wired `test/e2e/pooled-pg-topology-regression.test.ts` into the `deployment-matrix` direct-and-pooled PostgreSQL step in `.github/workflows/persistence-validation.yml` through transaction-mode PgBouncer with `GBRAIN_CI_REQUIRE_PGBOUNCER=1` and zero-skip execution receipts via `scripts/run-with-receipt.sh` and `scripts/require-executed-tests.ts`.
- Added workflow coverage in `test/scripts/data-safety-native-workflow.test.ts` pinning the new real-PgBouncer CI step and distinct endpoint assertions in `test/e2e/pooled-pg-topology-regression.test.ts`.

### Changed
- Isolated `GBRAIN_HOME` to the temporary run directory in `scripts/bench/pooled-pg-topology-regression.ts` (and its `--job-worker` subprocesses) and scrubbed ambient `DATABASE_URL` and `GBRAIN_DIRECT_DATABASE_URL` during `--run-e2e` runs so local benchmarks never touch an operator's home directory or ambient database configuration.
