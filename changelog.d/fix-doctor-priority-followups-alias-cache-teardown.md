**Doctor follow-up tests no longer leak privacy alias cache state across test files.**

### Fixed
- Cleared the shared private-visibility test cache in `afterEach` and `afterAll` teardown of `test/doctor-priority-followups.test.ts` so an opt-out test no longer leaves stale process-wide state that fails later ontology parity tests in the same test shard.
