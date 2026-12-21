---
bump: patch
important: data-loss
---

**Fix silent page-data loss when managed sync renames a live Markdown file onto a soft-deleted tombstone slug.**

### Fixed
- Prioritized live Git renames (including inexact edited renames, working-tree moves, held renames, and claim-routed tombstones) over soft-deleted tombstone revival in managed sync discovery (`src/core/persistence/sync-discovery.ts`) and pass batching (`src/core/persistence/sync-pass-run.ts`, `src/core/persistence/sync-pass-apply.ts`) so the renamed live page keeps its `page_id`, attachments, takes, grades, timeline, links, raw data, and history instead of reviving the dead tombstone and deleting the live page (#13015, contributed by @DaCal90).
- Added `src/core/persistence/sync-rename-tombstone.ts` to vacate a soft-deleted destination tombstone onto its purge-style slug (`<slug>~purged-<id>`) with `source_path = NULL`, a saved preimage version, repointed tombstone aliases, and moved slug bindings inside the rename transaction across inline sync (`sync-prepare.ts`), streamed sync (`sync-streamed.ts`), and managed file repair (`file-repair.ts`), locking all affected page keys in canonical order so `updateSlug` never hits a slug unique violation (#13015, contributed by @DaCal90).
