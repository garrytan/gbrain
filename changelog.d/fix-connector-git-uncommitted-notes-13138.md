---
important: data-loss
---
**Guard unmanaged Git-backed meetings and Slack syncs against overwriting or deleting uncommitted user notes (#13138).**

### Fixed
- Skipped rewriting unchanged unmanaged Git connector pages in `publishConnectorPage` (`src/core/connectors/api-source.ts`) so scheduled meetings and `--full` Slack syncs leave uncommitted local notes intact and report `up_to_date` when nothing changed upstream.
- Added an uncommitted-local-edit working-tree guard (`assertNoUncommittedLocalEdit`) plus lock-held `beforeCommit` preimage verification in `publishConnectorPage` so upstream meeting or Slack updates refuse with `revision_conflict` instead of overwriting uncommitted working-tree notes, while still allowing committed edits on already-indexed pages to update cleanly with prior notes preserved in Git history.
- Updated `deleteConnectorPage` on unmanaged Git sources to keep any working-tree file containing uncommitted local edits on disk with a stderr warning naming the path while still retiring facts and deleting the page from the brain database so deleted items do not stay searchable.
