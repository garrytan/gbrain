---
bump: patch
important: data-loss
---

**Stop phantom redirects from resurrecting deleted or moved canonical files or folding facts from missing stub files.**

### Fixed
- Held classic phantom redirects before materializing a missing canonical file whenever the canonical page records a checkout file (`source_path` or a `file://` `source_uri`), preventing uncommitted deletions or `git mv` renames from being resurrected or duplicated while preserving materialization for genuinely database-only canonical pages (#13020, contributed by @DaCal90).
- Resolved classic stub paths through `resolvePageWriteTarget` and required a recorded stub file (`source_path` or `file://` `source_uri`) to be present and matching on disk before folding its facts into the canonical page, while keeping `replaceableFile` unchanged for unrelated callers.
- Verified the stub page's canonical file target via `prepareFileTarget` before admission and inside `preparePhantomMerge` (with locked re-verification in `validate`) on managed brains so uncommitted stub deletions or renames fail closed instead of merging facts into the canonical page.
