# The brain store: doctor sync reads

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

These are the managed-sync cursor, failure, pass and durable-failure statements that `gbrain doctor` checks ran through
`executeRaw`. PGLite and Postgres run the same SQL as before (`src/core/engine-sql/doctor-sync.ts`; the text is pinned by
`test/doctor-sync-sql.test.ts`). The TypeScript side is `src/core/rust-engine/store-members/doctor-sync.ts`.

## Managed-sync members

A Rust brain keeps managed-sync cursors, failure rows, pass rows and the write requests they name, so these members read them
as the SQL does, through the members the sync status and the orphan classification already use:

| JS | Resolves | Reads |
| --- | --- | --- |
| `brain.listManagedSyncCursorFailureRows(sourceIds)` | the unfinished cursors of live source incarnations, each with its failure row, manifest path and the receipt of its pending request (`persistence::sync_status_reads`, `cursor_receipt_in`) | the cursor rows that carry a failure, for `readManagedSyncFailures` |
| `brain.listManagedSyncOrphanRowsets(sourceIds, movedMessage)` | the five lists (`cursors`, `failures`, `passes`, `retiredCursors`, `retiredFailures`), classified over the cursor, failure and pass checkpoint rows and the source's requests (`readManagedSyncOrphanRows` in `managed-sync-orphans.ts`, with `movedMessage` the text of the moved-checkpoint refusal) | the five reads of `classifyManagedSyncOrphans` |
| `brain.listDurableManagedSyncFailureKeys(keys)` | the failure keys that still have a durable row | the failure keys that still have a durable row, for `mirrorOnlyManagedFailures` |

A brain nothing has written to answers the empty value of each. The orphan classification sets `principal_live` from the local
writer row of a `local_cli` or `local_stdio` principal, as the SQL does.

`test/engine-parity/doctor-sync.test.ts` runs the members on PGLite, Postgres and Rust and compares them.
