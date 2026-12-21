---
bump: patch
important: data-loss
---

**Preserve committed sparse skip-worktree and symlinked pages, holds, and saved links across full sync, doctor scans, renames, and filesystem link extraction (#13029, #13032).**

<!-- behavior-change: sync_full_preserve_sparse_symlink_13029 -->

### Fixed

- Full-sync reconcile now preserves and holds committed sparse `skip-worktree` pages, symlinked notes, non-regular files, and files inside symlinked ancestor directories instead of soft-deleting them on `gbrain sync --full`, unattended `chunker_version` upgrades, `--include-gitignored`, or history fallbacks (#13029).
- Full-sync hold settlement now retains existing holds for unwalked sparse `skip-worktree` and symlinked paths (including monorepo `source-root` checkouts with `gitRoot` plumbing and non-ASCII UTF-8 paths via `core.quotepath=off` and `GIT_OPTIONAL_LOCKS=0`) so widening the sparse cone or replacing the symlink imports the file on the next sync (#13029).
- `scanMissingRecordedFiles`, `absentRecordedFile`, and incremental sync's rename lane now share the same sparse and symlink classifier so `gbrain doctor` no longer advises detaching committed sparse or symlinked pages and renames of sparse or symlinked notes hold cleanly without `SYMLINK_NOT_ALLOWED` failures (#13029).
- Filesystem-backed link extraction (`gbrain sync`, `gbrain extract links --source fs`, `extractForSlugs`, and `gbrain dream --phase extract`) now keeps off-disk sparse `skip-worktree` and held symlinked live pages in the link-target universe with their database `pages.type` seeded for pack-aware edge typing, keeps them out of readable on-disk paths so per-slug extractors never fail `ENOENT` or follow symlinks, and fails closed when Git cannot list index flags (#13032).
