**The optional Rust engine now refuses to go on with a transaction after a statement in it panics, so the half-made writes of that statement are never read or committed.**

### Fixed
- Rust engine (off by default): a statement that panicked inside a transaction left its writes in place. Later reads on that transaction saw them, and a panic part way through a merge into the stored records could commit half of the statement. The transaction is now rollback-only after a panic, as Postgres leaves a transaction after an error. Every later read, write, savepoint and commit is refused with `invalid_state`, and the rollback keeps nothing. While the panic unwinds, the engine touches only memory, never the store.
- Rust engine (off by default): a store call that panicked after its own statement had finished (for example while it published its result) left that statement's writes ready to commit. The transaction is now rollback-only after such a panic too.
- Rust engine (off by default): a statement whose merge into the stored records failed part way could leave the transaction usable for a moment. The transaction is now rollback-only for the whole merge, until every write is in.
- Rust engine (off by default): `readTransactionSettings` and `applyTransactionSettings` kept working on a rollback-only transaction. They now refuse with the same `invalid_state` error as reads and writes, as Postgres and PGLite refuse every command in an aborted transaction (SQLSTATE 25P02).
- Rust engine (off by default): `createVersion` and `updateSlug` reported a rollback-only transaction as a missing engine feature. They now pass the transaction's own error through.
- Rust engine (off by default): a panic after a commit was already saved could report the commit as failed. The commit is now reported as done.
- Rust engine (off by default): when a failed statement's id counters could not be written back, the transaction could hand out an id that a rolled-back statement had already used. That transaction is now rollback-only, and its rollback still moves the counters forward.
- Rust engine (off by default): after a failed statement inside a savepoint had set an id counter directly, the next id from that sequence was refused with `invalid_state`. The sequence now keeps allocating, from at or above the counter, with one writer or with several writers at once.

### Known limits
- Rust engine (off by default): if the store's own commit panics, the outcome is unknown, as with a lost Postgres COMMIT, and a later rollback does nothing. That commit's id counters can be lost, so an id can be reused.
- Rust engine (off by default): after a failed statement, only the `next_*` id counters are restored. The trust-proposal seed counter is not, so one of its ids can repeat. A fix is tracked before the Rust engine can be switched on by default.
- Rust engine (off by default): an id counter very close to its largest value can wrap around when a batch of ids is taken. A fix is tracked before the Rust engine can be switched on by default.
