---
important: data-loss
---
**Preserve saved links and fail closed when unreadable folders block incremental sync or filesystem extraction.**

### Fixed
- **Fail-closed markdown walk on unreadable directories** — `markdownWalk`, `indexMarkdownTree`, and `walkMarkdownFiles` now skip only confirmed mid-walk removals (`ENOENT` / `ENOTDIR`) and abort with `UnreadableMarkdownTreeError` naming every unreadable path and errno code (`EACCES`, `EPERM`, `EIO`) before link replacement runs. Both default incremental `gbrain sync` and `gbrain extract --source fs` preserve existing saved links into unreadable folders, leave affected pages unstamped for recovery, and exit non-zero instead of silently pruning links and stamping pages fresh.
- **Automatic incremental sync recovery after permissions return** — When an unreadable directory aborts inline post-sync extraction, incremental `gbrain sync` now holds `last_commit`, clears its checkpoint, and returns `status: 'partial'` with `reason: 'unreadable_paths'` (matching `sync --full` and `sync --working-tree`). Once directory permissions are restored, the next ordinary `gbrain sync` re-extracts any stale pages skipped via unchanged `content_hash` and advances cleanly without manual database intervention.
