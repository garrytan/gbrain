---
bump: patch
important: data-loss
---

**Keep uncommitted user-restored files on disk during managed 72-hour retention purges so restoring a deleted note from Git history is never silently undone.**

### Fixed
- Kept uncommitted user-restored files intact during 72-hour retention purges on managed brains whenever the tombstone's newest committed soft delete (from `delete_page` or a maintenance `submit_job` such as `managed_maintenance_phantom_delete`, including compacted receipts) had already removed the file on disk (`write_through.written = true`), publishing database-only with `write_through.skipped = restored_file` and omitting the origin-deletion marker so a later `git commit` and `gbrain sync` import the restored file cleanly (#13019, contributed by @DaCal90).
- Preserved leftover file cleanup when the newest committed soft delete skipped write-through (`write_through.written = false`), ignored redundant no-op repeat deletes when classifying write-through state, and re-checked both commit and restore races inside `validate(tx)` before publication.
- Extended managed sync's restored-file detection (`readFileRemovingDeletes`) to recognize file-removing `submit_job` soft deletes such as `managed_maintenance_phantom_delete` alongside `delete_page`, so committed restores made before retention purge are held for user consent rather than silently settled as deleted.
