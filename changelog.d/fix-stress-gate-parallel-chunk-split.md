**Slow test files in the pull-request stress check now split across parallel shards instead of running up to nine iterations on one runner.**

### Fixed
- Capped slow pull-request stress files at three iterations per shard in `scripts/stress/gate.ts` and kept split chunks on separate shards in `scripts/stress/plan.ts`, so stale master weights cannot push a single runner past the 35-minute timeout while every file still runs all 10 iterations.
- Sorted multi-shard stress failures by iteration number in `scripts/stress/gate.ts` so the report always cites the earliest failing iteration regardless of artifact order.
