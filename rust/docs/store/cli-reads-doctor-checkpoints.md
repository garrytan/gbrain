# The brain store: doctor checkpoint reads

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

These are the `op_checkpoints` and `ingest_log` statements that `gbrain doctor` checks ran through `executeRaw`. PGLite and
Postgres run the same SQL (`src/core/engine-sql/doctor-checkpoints.ts`; the three statements that splice a shared
predicate are pinned by `test/doctor-checkpoints-sql.test.ts`). The TypeScript side is
`src/core/rust-engine/store-members/doctor-checkpoints.ts`; the store side is `crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs`.

## Members the store serves

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.writeDoctorLastKnown({op, rows})` | one row per `(op, entry)`, replaced on a later write | `writeDoctorLastKnown` |
| `brain.readDoctorLastKnown(op)` | `[{fingerprint, entry}]` for the op | `readDoctorLastKnown` |
| `brain.readLatestConnectorReceipt()` | the summary of the newest `source_type = 'connector'` row, or null | `readLatestConnectorReceipt` |
| `brain.listFactsAbsorbFailureGroups()` | the last 24 hours of `facts:absorb` failures grouped by source and reason | `listFactsAbsorbFailureGroups` |
| `brain.readSyncAdmissionSettingRow(key, op, fp)` | the config value, with no dating row | `readSyncAdmissionSettingRow` |
| `brain.readHeldHitRows({ holdOp, pageIds, sourceIds, types, terms, cap })` | every `holdOp` record naming one of `pageIds` (of a source at the recorded incarnation) with its page's `knowledge_revision`, by fingerprint bytewise; then `{ could_affect }`: how many holds of unarchived sources in `sourceIds` (at most `cap`) name one of `pageIds`, a page of one of `types`, or hold one of `terms` as a whole word in `lower(path slug title)`. The TypeScript member passes each relevance pattern as its word and refuses any other pattern | `readHeldHitRows` |
| `brain.listDerivedOriginParks(op)` | `[{park}]`: the first record of each `op` parent whose fingerprint is the decimal id of a soft-deleted page, oldest parent first, ties by fingerprint bytewise | `listDerivedOriginParks` |

Last-known rows live in the housekeeping key space (`d 0x02 <op> 0x00 <fingerprint>`, a `HousekeepingRow`). The fingerprint is the
entry name and `completed_keys` is `[value]` as a jsonb value (keys ordered by length, then bytes), so a read returns what
PGLite's `completed_keys[1]` holds. A write with no rows does nothing.

`listFactsAbsorbFailureGroups` reverse-scans `INGEST_LOG` (rows are keyed by `created_at`, then id) and stops at the first row older
than 24 hours. Groups are keyed by source id and the reason up to the first `:`. They are returned in source byte order, then
count descending, then reason ascending, which is the SQL's `ORDER BY` with the `C` collation. `n` is the count as a string and
`newest` is the group's latest `created_at` as an ISO-8601 UTC string with microsecond precision.

`readSyncAdmissionSettingRow` reads the value through `getConfig`. The SQL also selected `updated_at` of the config row and the
pass row's `set_at`; the store keeps no dating row for a config key, so `row_value` and `set_at` come back null. With `set_at` unknown the admission status counts every open pass and unpublished destructive request as earlier
(`src/core/persistence/sync-admission.ts`), which is what a PGLite brain with no dating row already does; a Rust brain has no pass rows.

## Managed-sync and checkpoint reads (served from the checkpoint, source and page records)

Nine members read `op_checkpoints` rows the typed writers leave (eight in the table, the ninth below it): the managed-sync
cursor, failure and pass rows the typed managed-sync members write, purge parks (`recordPurgeFailureRecord`), identity
downgrades (`recordIdentityDowngrades`) and the rows any caller stores with the typed `writeOpCheckpointRecord(s)`. A parked
purge, a blocked managed sync, an open identity downgrade or a held atom therefore shows in `gbrain doctor` on a Rust brain.
The store side is `crates/gbrain-store/src/persistence/managed_checkpoint_reads.rs`; each read evaluates its statement over the parent rows
(`op_checkpoint.rs`), the source records and the page records, in byte order, and answers in the order the statement's
`ORDER BY` names (a statement with none answers in fingerprint or source id order). `listHeldManagedAtomRows` keeps the earliest row of each
request by `requestId COLLATE "C"` on Postgres and PGLite, so every engine orders requests by byte.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.listPurgeParks(op)` | `[{fingerprint, park}]` of each `op` row whose page (the record's `source_id` and `slug`) is soft-deleted at the microsecond the record's `deleted_us` names | `listPurgeParks` |
| `brain.listUnfinishedManagedSyncCursors()` | the fingerprints of `managed-sync` rows whose `done` is not `true`, dropped when a `managed-sync-failure` row of the same fingerprint was written before the cursor | `listUnfinishedManagedSyncCursors` |
| `brain.listManagedSyncPassStops(sourceIds)` | `[{fingerprint, updated_at, failure}]` of each `managed-sync-failure` row of a source at its current incarnation that has no `managed-sync` row | `listManagedSyncPassStops` |
| `brain.listManagedSyncBacklogHeaders()` | the first record of each unfinished `managed-sync` row naming a registered source at its current incarnation (or none) | `listManagedSyncBacklogHeaders` |
| `brain.readManagedSyncPassRow(op, fingerprint)` | `{value, updated_at, read_at}` or null (`read_at` is the store clock) | `readManagedSyncPassRow` |
| `brain.listLiveManagedSyncPassRows(op, sourceIds)` | `{source_id, value, updated_at, read_at}` of each source whose `<id>:<incarnation>` row exists, by source id | `listLiveManagedSyncPassRows` |
| `brain.listCheckpointBlockedSources(sourceIds)` | the distinct unarchived sources with an unfinished cursor whose pending intent is `managed_sync_checkpoint`, by id | `listCheckpointBlockedSources` |
| `brain.listHeldManagedAtomRows(sourceIds, excludedRole)` | one row per request of the held `managed-atoms` rows of a source's current incarnation (not of role `excludedRole`) whose page, for a page row, is live with the recorded hash, and that no row without `failure` completed for the same content; the earliest row of a request, by request id | `listHeldManagedAtomRows` |

`listOpenIdentityDowngrades(op, sourceIds)` calls the identity-downgrade read of `persistence/identity_downgrade.rs`
(`readIdentityDowngradeRows`), which already evaluates that statement under another op name.

## The one member with no writer on a Rust brain (answers empty)

`listCredentialResealHoldRows` reads the credential re-chunk holds, which only the credential re-seal migration writes, through
`executeRaw`. A Rust brain refuses `executeRaw` and has no other writer, so the member answers `[]` without a store call. This is a
known loss: a Rust brain never reports a credential re-chunk hold in `gbrain doctor`. A later writer must feed
`listCredentialResealHoldRows` to close it.

## Behaviors every engine shares

The Rust reads match the SQL statement for statement, so they keep four of its limits, each tracked as a `TODOS.md` row:

- `listHeldManagedAtomRows` drops a held row when any completed row of the same source, incarnation, kind, page (or locator)
  and content hash exists, whether or not it came after the hold (`doctor-held-atoms-earlier-completion`).
- `listCheckpointBlockedSources` joins a cursor to its source by id and archive flag only, so a cursor of an earlier
  incarnation still counts (`doctor-checkpoint-blocked-incarnation`).
- `listUnfinishedManagedSyncCursors` drops a cursor that a failure row written before it accompanies, so a resumed sync that
  fails again can read as healthy (`doctor-resumed-sync-failed-again`).
- `listManagedSyncPassStops` ignores the source's archive flag, so an archived source's old stop still counts
  (`doctor-archived-source-pass-stop`).

`crates/gbrain-store/tests/cli_reads_doctor_checkpoints.rs` covers the three served stores and `crates/gbrain-store/tests/persistence_managed_checkpoint_reads.rs` the managed-sync reads. `test/engine-parity/managed-checkpoints-on-rust.test.ts` fills each with real rows and compares the three engines. `test/engine-parity/doctor-checkpoints.test.ts`
runs every member on PGLite, Postgres and Rust and compares them.

`readSoakCounterRows` is served from the store now: it reads the day rows the typed `addSoakCounterEvent` writes after a
`gbrain repair --apply`, `sync unblock --apply`, `sources retry-held`, a recovery-flag sync and the needs-human sweep
(`readOpCheckpointRecords`, `completed_keys->0` of each found day; `test/engine-parity/soak-counter-writes.test.ts`).

`listFenceCandidateRecords` is served from the store now: the fence census writes its candidate rows (see [cli-reads-doctor-fence.md](cli-reads-doctor-fence.md)).
