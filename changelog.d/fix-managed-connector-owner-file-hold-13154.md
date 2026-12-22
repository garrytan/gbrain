**Hold a single locally edited, committed, or moved connector page on managed brains instead of wedging the whole source (#13154).**

### Fixed
- Classified pre-submission per-page owner-file refusals (`source_changed` with detail `file_database_drift` or `canonical_file_missing` and no `writeRequest`) as item-scoped content failures via `isOwnerFileRefusal` in `src/core/connectors/item-holds.ts` and exempted them from `abortsManagedRun` in `src/core/connectors/connector-hold-session.ts`, so Gmail, meetings, Slack, GitHub, and Google Contacts hold the single refused item after 3 runs and keep importing new items without overwriting the owner's edited or moved file. Contributed by @DaCal90 (#13154).
- Kept post-submission `source_changed` conflicts (carrying `writeRequest`) and source-level `source_changed` refusals source-scoped and run-aborting, while preserving the item-holds outage breaker when 5 or more files vanish at once.
- Preserved owner-edited, committed, or moved GitHub repository card pages in `refreshRepoCard` (`src/core/github-source.ts`) on both incremental and `--full` managed sweeps so later repositories keep syncing.
