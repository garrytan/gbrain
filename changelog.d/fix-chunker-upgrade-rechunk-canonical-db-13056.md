---
bump: patch
---

**Re-chunk eligible pages from canonical database state during a `chunkerStamp()` upgrade sync instead of running a destructive full disk re-import.**

### Fixed

- Replaced the `performFullSync` fallback in the classic sync `chunker_version` gate when `lastCommit === headCommit` with a canonical-database re-chunk pass (`src/commands/sync/rechunk.ts`) that rebuilds and re-seals eligible inline markdown, code, and segmented pages directly from stored database state while preserving unchanged chunk embeddings.
- Preserved database-only body edits, frontmatter-only database edits (including title, tags, custom fields, and `visibility` settings), and `page_versions` history without re-reading disk files or writing new revisions during a chunker-stamp upgrade sync.
- Prevented chunker-stamp upgrade syncs from soft-deleting committed pages absent from the working tree (uncommitted deletes or sparse checkouts) and prevented uncommitted `git mv` state from deleting the original slug or importing the uncommitted destination.
- Re-chunked and re-sealed held pages from their canonical database rows during chunker-stamp upgrades so held pages remain fresh and searchable without clearing active holds or importing invalid working-tree files.
