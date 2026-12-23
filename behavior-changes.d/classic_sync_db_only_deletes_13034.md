---
kind: fix
---
Classic (unmanaged) incremental, working-tree, rename, and full sync now honor storage.db_only in gbrain.yml across all delete paths (including spaced and accented folders, frontmatter-overridden slugs, and monorepo subdirectory sources without sibling leakage) and gbrain doctor missing_recorded_files shares the same verdict so kept database-only pages no longer produce false deletion warnings, while invalid or ambiguous gbrain.yml configs fail closed with a distinct diagnostic and storage_invalid_kept count.
