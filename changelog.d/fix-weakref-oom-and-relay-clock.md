**Let closed local PGLite databases release their memory, spread heavy test suites across CI runners, and stop relay clock tests from expiring after seven days.**

### Fixed
- Hold engine privacy registrations weakly in `src/core/search/private-visibility.ts` (including recovered degraded engines before retry and `RustEngine` root lookup) and clear PGLite transaction handles when a transaction closes so finished databases can be garbage-collected without weakening privacy checks.
- Spread memory-heavy unit test files evenly across paired CI runners in `scripts/sharding.ts` so heavy suites do not cluster on the same worker.
- Pass explicit simulated timestamps in `test/relay-v1-1.test.ts` so relay delivery tests stay deterministic regardless of the current calendar date.
