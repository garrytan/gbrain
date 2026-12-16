**Use steal-filtered thread CPU timing and paired ratios for the context-pack performance gate, narrow C5 retrieval snapshot comparisons, and assert zero cold-connect sinks in the disconnect watchdog test.**

### Fixed
- The `context_pack` latency gate in `test/entity-card-perf.slow.test.ts` now measures steal-filtered thread CPU time across best-of-3 passes with an alternating pack-to-cards paired ratio guard, checks card counts on every sampled iteration, keeps the sub-second budget intact, and continues logging wall-clock p50 and p99 latencies.
- `test/search-c5-identical.test.ts` now excludes non-deterministic telemetry envelopes (`timings`, `outcome`, `cost`) while keeping every other `_meta.retrieval` field fail-closed against the C5 result-parity snapshot.
- `test/pglite-disconnect-watchdog.test.ts` now asserts `SINKS === 0` directly after cold `PGLiteEngine` `connect()` so even a single cold-import background-work sink leak fails immediately on pull-request checks.
