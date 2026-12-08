**`gbrain engine swap --to <old engine>` now fails a managed brain back from the Rust engine with its managed mode.**

### Added
- Failback of a managed brain (with `GBRAIN_SWAP_MANAGED=1` or config `engine.swap.managed` on). Besides the pages, facts, open loops, config keys and sources, it copies the managed-mode tables the Rust engine changed since the swap (the mode record, worktrees, bindings, requests, effects, counters, local writers, topology changes, worktree refreshes, sync markers and op checkpoints) back to the old primary. The old primary's writer guard stays on while it copies, the mode record is written last, and a managed difference found at verify refuses with `failback_mismatch` (code `failback_managed_mismatch`).
- The Rust store serves the rows of those tables through `carryManagedExport`: read only, in pages of at most 1000 rows, allowed under a write fence.
- `failback_unavailable` names six managed reasons: `managed_not_drained`, `managed_identity_changed`, `managed_publication_changed`, `managed_source_identity`, `managed_unbounded` and `managed_export_unserved`.
- The failback plan prints a "Managed mode" section: the relations it copies, the ones it does not, `request_page_id_cleared`, and the known limits. `gbrain engine swap --status` shows managed relation counts.

### Fixed
- A failback that stopped after the config named the old engine again, and before its record said `switched`, left neither engine writable: the rerun and `--resume` both refused `failback_unavailable`. Now `--resume` finishes it from the last check; a write that reached the Rust engine in between gives authority back to Rust with `failback_mismatch`. This applies to managed and unmanaged brains.

### Changed
- A managed brain's failback with the switch off now refuses `managed_storage` at stage `failback` and writes nothing. An unmanaged brain's failback, plan and output are unchanged.

### Known limits
- `persistence_consumers` is not copied. Failback registers protocol 2 again for active worktrees of carried skill requests; other `persistence_writer_protocols` rows keep their swap-time values.
- `persistence_requests.page_id` follows a live Rust page to its id on the old primary; failback clears the id for a deleted page. The plan counts these as `request_page_id_cleared`. Sync holds and import provenance follow their page ids; failback drops provenance for a deleted page.
- `sync_wanted_markers.job_id` comes back null, and `op_checkpoint_paths.created_at` is not exported (a kept row keeps the primary's value; a new row gets the column default).
- In nullable jsonb columns, SQL NULL and JSON `null` read the same on export. Required jsonb columns preserve JSON `null`. A trigger disabled and enabled again inside one owner transaction cannot be detected.
- Failback does not rebind a worktree to another host and does not fence the Rust store while it copies. The storage format does not change.
