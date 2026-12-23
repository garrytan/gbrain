---
bump: patch
important: data-loss
---

**Prevent classic incremental, working-tree, rename, and full sync from soft-deleting pages under declared `storage.db_only` folders in `gbrain.yml`.**

<!-- behavior-change: classic_sync_db_only_deletes_13034 -->

### Fixed

- Added shared classic sync `storage.db_only` delete protection (`src/commands/sync/db-only.ts`) that evaluates both source-local and git-root `gbrain.yml` files in alignment with `.gitignore` management, including ancestor rules covering nested subfolder sources, NFD/NFC spaced and accented folder names, code-strategy flattened slugs, symlinked repository roots, and monorepo sibling isolation (#13034).
- Filtered `storage.db_only` and fail-closed invalid-config deletions and rename-paired untracks in preflight before the working-tree mass-delete valve and dry-run reporting while preserving the raw detached-HEAD mass-delete floor, resolving stored database slugs via `resolveSlugsByPaths`, protecting same-slug rename targets, flattened code aliases, and streamed large-Markdown imports from overwriting canonical database pages or stripping privacy labels, and keeping defense-in-depth guards in `runDeletesPhase`, `renames.ts`, `holds.ts` held-rename replay, `sweepUnsyncableModified`, and derived or dream Markdown write-through helpers.
- Partitioned `storage.db_only` and fail-closed invalid-config slugs in full-sync reconciliation (`reconcileFullSyncDeletes`) and replayed in-tier git renames ahead of `gbrain sync --full` walking, the mass-delete valve, write-through re-export, and delete caps so `gbrain sync --full` keeps database-only pages without tripping valves, diluting brake denominators, dropping `skip_worktree` holds, duplicating private rows on rename, or re-exporting pages to disk.
- Aligned `gbrain doctor` `missing_recorded_files` and `restore_page` absent-file checks (`src/core/persistence/detached-pages.ts`) with classic sync's `storage.db_only` verdict so kept database-only pages stop triggering false doctor warnings while preserving detached restores, `repair uncommitted-deletions`, and fail-closed plain-restore refusals when `gbrain.yml` is unreadable or broken.
- Preserved fail-closed `#8007`/`#8015` behavior when `gbrain.yml` is unreadable, has overlapping tiers, uses unresolved syntax, or carries deprecated `supabase_only` alongside canonical keys, emitting a distinct invalid-config warning and reporting `storage_invalid_kept` while continuing to soft-delete genuinely removed non-`db_only` pages.
- Updated `docs/storage-tiering.md` and added dual-backend PGLite and PostgreSQL regression coverage including `remote=true` `sync_brain` execution.
