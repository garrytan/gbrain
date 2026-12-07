# The brain store: doctor sync reads

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

These are the managed-sync cursor, failure, pass and durable-failure statements that `gbrain doctor` checks ran through
`executeRaw`. PGLite and Postgres run the same SQL as before (`src/core/engine-sql/doctor-sync.ts`; the text is pinned by
`test/doctor-sync-sql.test.ts`). The TypeScript side is `src/core/rust-engine/store-members/managed-sync-rows.ts` (the shared row helpers are in
`managed-sync-rows-model.ts`).

## Members served from the op checkpoint rows

The managed-sync cursor (`managed-sync`), failure (`managed-sync-failure`), manifest and pass (`managed-sync-pass`) rows are
written through the typed checkpoint writers (`writeOpCheckpointRecord`, `recordManagedSyncFailure`), and the requests they
point at through the request store, so a Rust brain has them. Each member reads the rows with `listOpCheckpointRecords` and the
sources and requests with their own list reads, and evaluates the statement's predicates in TypeScript:

| JS | Resolves | Reads |
| --- | --- | --- |
| `brain.listManagedSyncCursorFailureRows(sourceIds)` | the unfinished cursors of live source incarnations with their failure row, manifest path and the receipt of the pending request (the request of that id, source incarnation and principal), as `readManagedSyncFailureRows` builds them plus the receipt | `readManagedSyncFailures` |
| `brain.listManagedSyncOrphanRowsets(sourceIds, movedMessage)` | the five rowsets (`cursors`, `failures`, `passes`, `retiredCursors`, `retiredFailures`), from the same classification `listManagedSyncOrphanRows` does, with `movedMessage` the refusal message a lost-race checkpoint carries | the five reads of `classifyManagedSyncOrphans` |
| `brain.listDurableManagedSyncFailureKeys(keys)` | the keys that still have a `managed-sync-failure` row, under any incarnation | `mirrorOnlyManagedFailures` |

Rows come back in the store's byte order where the statement leaves its order to the database; the stamps are UTC strings to the
millisecond where the statements return a timestamp.

`test/engine-parity/doctor-sync.test.ts` runs the members on PGLite, Postgres and Rust and compares them.
