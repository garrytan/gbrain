**The engine swap check now says plainly that a PGLite brain compares no writes, so PGLite brains cannot pass the write check (criterion 5) until order-safe capture lands.**

<!-- behavior-change: shadow_pglite_write_sampler -->

### Changed
- Named loss: PGLite write compares are 0; PGLite brains cannot pass the write check (criterion 5) until order-safe capture lands. A PGLite brain still builds no shadow write sampler, so criterion 5 there reads `missing` (no evidence), as before, and never passes. The swap check now enforces this itself: a write tally an earlier build saved on a PGLite brain no longer counts toward criterion 5. `gbrain engine shadow status`, the swap plan and the swap report now name this loss.
- Criterion 5 in the swap report now lists the write samples that were not compared, by reason (for example `postgres_sampling_off 12` or `send_shed 1`). The list is information only and never moves the verdict.

### Fixed
- When the engine factory wraps a file-backed brain with the shadow's write hold before it connects, the datastore path is now found through the wrapper, so activation registers the datastore with the managed-storage filesystem guard and spooled cron runs are drained. Shipped brains do not build that hold today; the fix keeps the test-only path correct.

### Cost
- None on a PGLite brain: it builds no write sampler, so a save makes no extra durable write (37 saves with write comparison on made 0 owed-record writes, the same as with it off). No change on Postgres.
- Known limits, reachable only with a test-only switch that no shipped code turns on: with the hold on, a sampled save can be overtaken or overwritten by a later save of the same page, can roll back another caller's open transaction on PGLite's single connection, and can stall behind a dated link batch. These wait for order-safe capture.
