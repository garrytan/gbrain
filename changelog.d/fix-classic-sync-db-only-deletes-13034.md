---
bump: patch
important: data-loss
---

**Prevent classic incremental, working-tree, and full sync from soft-deleting pages under declared `storage.db_only` folders in `gbrain.yml`.**

<!-- behavior-change: classic_sync_db_only_deletes_13034 -->

### Fixed

- Added shared classic sync `storage.db_only` delete protection (`src/commands/sync/db-only.ts`) that evaluates both source-local and git-root `gbrain.yml` files in alignment with `.gitignore` management, protecting monorepo `source-root` and `git-root` scopes while isolating sibling subtrees (#13034).
- Filtered `storage.db_only` and fail-closed invalid-config deletions in preflight before the working-tree mass-delete valve and dry-run reporting, resolving stored database slugs via `resolveSlugsByPaths` so frontmatter-overridden slugs are protected before the cap as well as in defense-in-depth checks right before `softDeleteSyncPages` in `runDeletesPhase` and `sweepUnsyncableModified`.
- Partitioned `storage.db_only` and fail-closed invalid-config slugs in full-sync reconciliation (`reconcileFullSyncDeletes`) ahead of the mass-delete valve, write-through re-export, and delete caps so `gbrain sync --full` keeps database-only pages without tripping valves or re-exporting them to disk.
- Preserved fail-closed `#8007`/`#8015` behavior when `gbrain.yml` is unreadable, has overlapping tiers, uses unresolved syntax, or carries deprecated `supabase_only` alongside canonical keys, emitting a distinct invalid-config warning and reporting `storage_invalid_kept` while continuing to soft-delete genuinely removed non-`db_only` pages.
- Updated `docs/storage-tiering.md` and added dual-backend PGLite and PostgreSQL regression coverage including `remote=true` `sync_brain` execution.
