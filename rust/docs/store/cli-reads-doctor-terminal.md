# The brain store: doctor terminal write failure reads

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

These are the request-journal reads behind `gbrain doctor`'s `persistence_terminal_failures` check, `gbrain sources writer status`
and the terminal-failure gauges. PGLite and Postgres run the same SQL as before (`src/core/engine-sql/doctor-terminal.ts`; the text
is pinned by `test/doctor-terminal-sql.test.ts` against the classifier fragments in `src/core/persistence/terminal-failures.ts`).
The TypeScript side is `src/core/rust-engine/store-members/doctor-terminal.ts`; the store side is
`rust/crates/gbrain-store/src/cli_reads/doctor_terminal.rs`.

## Served from the store

| JS | Reads |
| --- | --- |
| `brain.readTerminalFailureGroups({ spanDays, windowDays, sourceIds })` | the grouped aggregate: one row per classifier key per source, a total row per source, the 7-day buckets, and the supersession verdict |
| `brain.listTerminalFailureBatch({ sourceId, windowDays, before, limit })` | the drill-down: terminal receipts of one source, newest first, each paired with its later request |

The classification the SQL splices from TypeScript constants (knock-on origin and messages, the superseded-pass message, fixed-in
builds, connector write kinds, page-removal operations, the connector retry lineage depth, and for GST-3450 the managed-sync page
write kinds and the caller page-content operations) goes in with each call as `rules`, so
the store tests the same strings the SQL does and a constant changed in TypeScript cannot drift from it. The store ports the
classification (`recovery`, `terminal`, `ended`, `routed_message`, `knock_on`, `historical_by_build`, `schema_missing`,
`connector_retry` with its lineage depth) and the supersession and pass-superseded resolution. A refused managed-sync page import or
delete that a later committed write of the page settles (a caller page write or removal, or a request bound to a worktree) is
`settled`: it stays resolved and in the totals, but leaves the last-24-hours and daily counts, as in the SQL.

Differences from the SQL a caller can see on a Rust brain:

- The 5-second statement and connection deadline is not enforced. The members take the same `opts` (`timeoutMs`, `signal`) the SQL
  path uses, and the Rust members ignore them, so a slow read there is unbounded.
- The grouped-aggregate parity case does not seed recovery records, so cross-arm only the Rust unit tests
  (`cargo test -p gbrain-store cli_reads_doctor_terminal`) cover recovery and the archived-source window; the parity case seeds every
  other column.

## Open-pass blockers

Served from the store (`rust/crates/gbrain-store/src/persistence/pass_blockers.rs`), over the same records the checkpoint validation
reads (see "Checkpoint validation" in [persistence.md](persistence.md)):

| JS | Reads |
| --- | --- |
| `brain.listOpenPassCheckpointBlockers({ passOp, sourceIds })` | `{ source_id, worktree_id, checkpoint }` for each non-archived source (in `sourceIds` when given) bound at its current incarnation whose pass row (`passOp`, fingerprint `<source>:<incarnation>`) has `telemetry.outcome = 'open'` and has a `managed_sync_checkpoint` request pending (`queued`, `running`, `recovering`) on the bound worktree with `intent.passId` equal to the row's `telemetry.pass_id` |
| `brain.listWorktreeBlockerRequests({ worktreeId, checkpoint })` | up to 20 requests of the worktree that hold a recovery record and up to 20 pending `managed_sync_import`, `managed_sync_delete` or `managed_sync_checkpoint` requests other than `checkpoint`, one `{ request_id, slug, state, code, recovery }` per request, the recovery row when a request is both |

The binding is the source's `persistence_source_bindings` row, the pass row is the source's `op_checkpoints` row, and a request
names a worktree through the `worktree_id` stored beside its record. A brain with no binding, no open pass or no request on the
worktree answers `[]`, as Postgres answers a database nothing has written to. `worktreeId` is checked as the statement's `::uuid`
cast checks it; `checkpoint` is compared as text, so another spelling of the id is another id. Postgres fixes no order for either
read: the store answers the pass read by source id and the checkpoint request's sequence, and the worktree read by request id, as
`DISTINCT ON (request_id)` orders it. `readCheckpointBlockerMap` reaches `listWorktreeBlockerRequests` only through a row of
`listOpenPassCheckpointBlockers`, so the two are served together.

`test/engine-parity/doctor-terminal.test.ts` runs all four members on PGLite, Postgres and Rust and compares them; the open-pass case
seeds a worktree, a source binding, a pass row and requests, so it runs on an arm that reports `managed_persistence`.
