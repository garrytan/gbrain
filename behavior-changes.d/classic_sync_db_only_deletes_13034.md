---
kind: fix
---
Classic (unmanaged) incremental, working-tree, and full sync now honor storage.db_only in gbrain.yml across all delete paths, keeping live database pages whose files were untracked, ignored, or removed from disk (including frontmatter-overridden slugs and monorepo subdirectory sources) while failing closed with a distinct invalid-config diagnostic and storage_invalid_kept count when gbrain.yml is unreadable, overlapping, unresolved, or ambiguous.
