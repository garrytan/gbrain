# remediation records: the reindex spend read and the impact log row

Code: `src/core/rust-engine/store-members/remediation-records.ts`; the spend read is served by
`rust/crates/gbrain-store/src/chunk_queries/walk_reads.rs` through the napi method in
`rust/crates/gbrain-napi/src/families/chunk_queries.rs`. The reference is `src/core/engine-sql/remediation-records.ts`.

## Members

| Member | State |
|---|---|
| `readReindexSpendInputs(chunkerVersion, type)` | served |
| `insertImpactLogRow(row)` | served |

`readReindexSpendInputs` counts the live markdown pages (`page_kind = 'markdown'`, no `deleted_at`, of `type` when one
is named) whose `chunker_version` is below `chunkerVersion` or whose contextual retrieval mode (the aliases family's
state) is unset. A page with no recorded chunker version is not below the fence, as `NULL < n` is not true in SQL; it
still counts when its mode is unset. `chars` sums `LENGTH(compiled_truth) + LENGTH(timeline)` in characters (Unicode
scalar values, as Postgres counts them); a page whose body columns are NULL (a segmented shell) is counted but adds no
characters, as `NULL + n` adds nothing to `SUM`.

`insertImpactLogRow` appends one durable `migration_impact_log` row, as the master INSERT does
(`src/core/rust-engine/store-members/track2-repair.ts`, stored by `rust/crates/gbrain-store/src/facts/part7_repair33.rs`).
The row and its id sequence are written in one store transaction, so an aborted write leaves neither. A `job_id` that
names no job is refused as the foreign key refuses it, NUL bytes in a text field and a non-finite metric are refused,
and deleting a job sets `job_id` to null on its impact rows only (`ON DELETE SET NULL`). The delete removes the job's
`0x14` job-id index keys through that index, but it finds the impact rows by a full scan of the `0x12` impact log,
because a store written before the index has rows with no index entry. The scan stays until a `0x14` backfill lands.
