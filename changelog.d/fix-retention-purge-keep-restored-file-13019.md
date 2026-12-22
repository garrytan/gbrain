---
bump: patch
important: data-loss
---

**Keep uncommitted user-restored files on disk during managed 72-hour retention purges so restoring a deleted note from Git history is never silently undone.**

### Fixed
- Kept uncommitted user-restored files intact during 72-hour retention purges on managed brains whenever the tombstone's newest committed soft delete (`delete_page`, a maintenance `submit_job` such as `managed_maintenance_phantom_delete` or `managed_maintenance_file_drift_remove`, or a deleting `revert_version`, including compacted receipts) had already removed the file on disk (`write_through.written = true`) or the tombstone was sync-made (`managed_sync_delete`), publishing database-only with `write_through.skipped = restored_file` and omitting the origin-deletion marker unless an active `tombstone_edited` hold requires LC-1 preservation (#13019, contributed by @DaCal90).
- Preserved leftover file cleanup when the newest committed soft delete skipped write-through (`write_through.written = false`, including compacted maintenance deletes), ignored redundant no-op repeat deletes when classifying write-through state, and purged only the database record when the file is gone from both disk and Git, so a file restored at any point during the purge is never removed and never wedges the worktree in `unexpected_file_bytes`. A file that only looks missing because the disk or the Git repository cannot be read now defers the purge to a later run.
- Extended managed sync's restored-file detection (`readFileRemovingDeletes`) to recognize file-removing `submit_job` and deleting `revert_version` soft deletes alongside `delete_page`, so committed restores made before retention purge are held for user consent rather than silently settled as deleted.
