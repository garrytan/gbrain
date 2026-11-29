**A Rust brain can now run the write transactions an import opens.**

`gbrain import <dir> --no-embed` on a Rust brain used to stop at the first write transaction it opened. The Rust engine now runs `transaction`, `transactionDirect` and `lockPageKeys`, with a writer gate that makes other writes wait while a transaction is open, nested transactions as savepoints, and the trust and attribution settings kept per transaction. It also reads and registers the local writer row that every CLI write checks. The import now gets as far as the belief-ledger source read, which a later part serves.

### Fixed
- A nested transaction that fails, or ends with its own nested work still running, rolls back the whole transaction instead of committing part of it.
- A write still in flight when its nested transaction fails is rolled back with it, and a write made on the parent while a nested transaction is open survives that nested transaction's rollback.
- A nested transaction's rollback leaves unset trust settings unset instead of turning them into empty strings.
- `disconnect` no longer hangs when a shutdown hook waits for a transaction that was called before shutdown began.
- A write inside a read-only transaction is refused with the read-only error (`25006`) and writes nothing.
- Backups and other snapshot reads are not held behind the writer gate.

PGLite and Postgres brains are unchanged. Nothing to do on upgrade.

<!-- public-surface: no-behavior-change: Rust engine only; no command, flag or exit code changes -->
