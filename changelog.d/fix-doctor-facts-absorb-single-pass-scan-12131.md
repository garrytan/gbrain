**Rewrite `gbrain doctor` dead facts-absorb and persistent writer-contention scans to a single pass without schema changes (#12131).**

### Fixed
- Replaced the correlated `NOT EXISTS` subqueries in `factsAbsorbJobsStillDead` and `persistentWriterContention` inside `src/commands/doctor/checks/knowledge-health.ts` with bounded single-pass `UNION ALL` and window scans over usable completed `minion_jobs` rows so doctor no longer falls into quadratic scans after old failures are retried, when scoped to a source, or under hot-page writer contention (contributed by @DaCal90, @DaMa02, and @tadatrolai).
- Added deterministic PGLite and PostgreSQL regression tests in `test/doctor-facts-absorb-single-pass-12131.test.ts` (registered in `test/postgres-unit-arms.txt`) verifying exact row-level equivalence, linear `EXPLAIN ANALYZE` row touches, and healthy-queue short-circuiting.
