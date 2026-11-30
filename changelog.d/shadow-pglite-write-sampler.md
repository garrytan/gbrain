**The engine swap check now counts the writes a PGLite brain's shadow draws and says plainly that none is compared yet, so PGLite brains cannot pass the write check (criterion 5) until order-safe capture lands.**

<!-- behavior-change: shadow_pglite_write_sampler -->

### Changed
- A PGLite brain whose engine shadow compares writes now builds the write sampler, as a Postgres brain does. Each page or link write it draws runs exactly as with sampling off: nothing is read before it and nothing is held. It is counted `uncomparable` as `pglite_sampling_off`. Before, the sampler was never built on PGLite, so status read `capability_missing` with no counts.
- Named loss: PGLite write compares are 0; PGLite brains cannot pass the write check (criterion 5) until order-safe capture lands. Criterion 5 on a PGLite brain now reads `0 of 1000 comparable write comparisons`, not `missing`. `gbrain engine shadow status`, the swap plan and the swap report name this loss.
- Criterion 5 in the swap report now lists the sampled writes that were not compared, by reason (for example `pglite_sampling_off 8` or `postgres_sampling_off 12`). The list is information only and never moves the verdict.

### Fixed
- When the engine factory wraps a file-backed brain with the shadow's write hold before it connects, the datastore path is now found through the wrapper, so activation registers the datastore with the managed-storage filesystem guard and spooled cron runs are drained. Shipped brains do not build that hold today; the fix keeps the test-only path correct.

### Cost
- Measured on a small local PGLite brain at write sample rate 1 against rate 0 (200 saves per run, 8 interleaved runs): no measurable change per save (page save median 3.11 ms against 3.10 ms, link save 1.40 ms against 1.43 ms). Not measured: each sampled write also sends one sample line to the shadow child and is owed in the shared owed-record window (about two durable writes per 100 ms window), as on Postgres.
- Known limits, reachable only with a test-only switch that no shipped code turns on: with the hold on, a sampled save can be overtaken or overwritten by a later save of the same page, can roll back another caller's open transaction on PGLite's single connection, and can stall behind a dated link batch. These wait for order-safe capture.
