**Ghost-page retirement apply no longer fails with false revision conflicts, file-drift compare hints match the `--state file_gone` filter, and deleting pages clears orphaned sync holds atomically.**

### Fixed
- Fixed ghost-page retirement preparation (`gbrain repair file-drift --held --side deleted --state file_gone --prefer file --apply` and `gbrain repair ghost-pages --apply`) so root metafiles, non-Markdown files in subdirectory `git-root` sources, and pages without a recorded `source_path` in subdirectory sources retire cleanly instead of failing back to back with `revision_conflict`.
- Aligned `canonicalPath` with `prepareFileTarget` (using `slugPathFile` and `withheld_source_path`), separated preparer refusals (such as move vetoes) from `changed_since_preview` conflicts, and preserved the concrete conflict reason in persisted error messages while keeping optimistic concurrency and file-restoration protections intact.
- Shared one `file_gone` filter and eligibility predicate between `gbrain repair file-drift --held` compare hints and `--held --side deleted --state file_gone --prefer file` preview selection so compare never recommends `--state file_gone --prefer file` for holds or states that command does not select.
- Cleared orphaned `worktree_dirty`, `file_unreadable`, and other sync holds atomically during `delete_page` (soft delete and `--purge`) and ghost retirement when the deleted page's file is absent or removed, while preserving holds on live pages, shared-origin files, and database-only deletes whose files still exist on disk.
- Extended managed sync deletion settlement and `gbrain sync unblock --apply` to release already-stuck holds whose pages are deleted and whose files are gone from HEAD and the working tree, with zero side effects on repo-less brains.
- Reported by @rkis-bot (#11057).

<!-- behavior-change: file_drift_ghost_retire_delete_holds_11057 -->
