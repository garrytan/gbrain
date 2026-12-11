**Windows origin lookups on `pages` now use an expression B-tree index instead of full-table sequential scans.**

### Fixed
- Added migration v350 (`pages_source_lower_path_idx` on `pages (source_id, lower(replace(source_path, chr(92), '/'))) WHERE source_path IS NOT NULL`) covering both `assertSyncPageOrigin` (`src/core/persistence/sync-origin.ts`, including soft-deleted tombstones) and `assertOriginUnclaimed` (`src/core/persistence/origin-guard.ts`). On large vaults (50k-100k+ pages) synced on Windows, PostgreSQL previously fell back to a sequential scan of `pages` per file because neither `pages_live_origin_key (source_id, source_path)` nor `pages_source_path_idx (source_path)` matched the normalized expression predicate.
