**Keep nightly race-hunt shards inside the 65-minute timeout on slow CI runners.**

### Fixed
- Lowered the nightly race-hunt shard budget from 55 minutes to 36 minutes and raised the three-iteration floor ceiling from 36 to 56 shards in `scripts/stress/gate.ts`, keeping slow Ubicloud runners inside the unchanged 65-minute job timeout while preserving 12-runner concurrency, single-worker isolation, grouped three-iteration skip detection, and the 1,980 shard-minute floor plus one isolated addon shard.
- Updated race-hunt documentation in `scripts/stress/README.md` and `docs/architecture/key-files/tooling-and-tests.md`, and added targeted regression coverage in `test/scripts/stress-gate.test.ts` for warm slow-runner headroom, evicted-stress-cache fallback, isolated-addon partial-cache coverage, and loud over-budget failure when all weight caches are empty.
