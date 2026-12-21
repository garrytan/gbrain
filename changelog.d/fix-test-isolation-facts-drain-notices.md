---
bump: patch
---

**Isolate process-wide facts drain notices across test files in parallel unit shards.**

### Fixed

- Reset process-wide facts drain notices via `__resetFactsDrainNoticesForTests()` in `afterEach` and `afterAll` hooks across every test file calling `runFactsDrain` or `runPhaseFactsDrain` so `facts_drain_first_run` cannot leak into subsequent shard tests.
- Added defense-in-depth facts drain notice resets in `test/search/term-evidence.test.ts` without weakening its strict `_meta` assertions.
- Extended `scripts/check-test-isolation.sh` rule R9 and added a static regression test verifying that every test file calling `runFactsDrain` or `runPhaseFactsDrain` resets drain notices in an `afterEach` or `afterAll` hook.
