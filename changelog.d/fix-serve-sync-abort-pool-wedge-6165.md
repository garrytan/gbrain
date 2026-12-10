**Stop `gbrain serve` Postgres pools from wedging when a background sync aborts at its deadline.**

### Fixed
- Prevented the vendored Postgres driver from handing a connection with an active ordinary query to a queued `reserve()` or `begin()` caller in `onopen()`, and moved discarded reservations out of the `reserved` pool queue immediately so `checked_out` drops without waiting on socket close (GST-6165).
- Threaded abort signals through `withReservedConnection`, `withBoundedReadSession`, managed sync git streaming (`hardenedGitStream`), lane begin/turn waits (`closeLaneRun` with abort), and persistence consumer group publishing so deadline aborts and `SIGTERM` cancel in-flight queries and release Postgres pool slots promptly (GST-6165).
- Armed `runDrain` abandonment on caller signal aborts even without an explicit `deadlineAtMs`, skipped post-abort ghost counting and tail passes in `performManagedBranch`, wired `shutdownDelegatedSync()` before `engine.disconnect()` during `gbrain serve` shutdown, and coalesced `/admin/api/stats` into one abortable query (GST-6165).
