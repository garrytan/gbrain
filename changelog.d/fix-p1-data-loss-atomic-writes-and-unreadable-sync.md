---
important: data-loss
---

**Guard file/lock writes against full-disk truncation and preserve live pages when sync meets an unreadable directory.**

### Fixed
- **Atomic file and lock writes on full disk (#12105)** — `gbrain files restore` now writes through `atomicWriteFileSync` and logs the storage path on failure so a truncated restore is never mirrored over the sole stored copy; `gbrain files upload-raw` stages and flushes via `atomicCopyFileSync` before replacing a banked attachment; sibling `.supabase` and `.redirect.yaml` writers use `atomicWriteFileSync`; `acquirePageLock` removes its exclusively created lockfile on write failure and `refresh()` stages and renames atomically so a full disk cannot leave a 0-byte lock blocking writers for 5 minutes.
- **Fail-closed sync deletion on unreadable directories (#12104)** — Both `gbrain sync --full` and `gbrain sync --working-tree` now gate page deletion strictly on `ENOENT` or `ENOTDIR`; unreadable paths (`EACCES`, `EIO`, including `chmod 111` directories) preserve live pages, emit a warning with the error code and path, and keep working-tree sync state from advancing until permissions return. Contributed by @DaCal90.
