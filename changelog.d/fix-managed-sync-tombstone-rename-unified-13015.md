---
bump: patch
important: data-loss
---

**Fix silent page-data loss when managed sync renames a live Markdown file onto a soft-deleted tombstone slug.**

### Fixed
- Prioritized live Git renames (including inexact edited renames, working-tree moves, held renames, user-deleted tombstones, and claim-routed tombstones) over soft-deleted tombstone revival in managed sync discovery (`src/core/persistence/sync-discovery.ts`) and pass execution (`src/core/persistence/sync-pass-run.ts`, `src/core/persistence/sync-pass-apply.ts`, `src/core/persistence/sync-run.ts`) while deferring rename-origin deletes whose destination is still in-flight and excluding code and image paths (#13015, contributed by @DaCal90).
- Added `src/core/persistence/sync-rename-tombstone.ts` to vacate a soft-deleted destination tombstone onto its purge-style slug (`<slug>~purged-<id>`) with `source_path = NULL`, a saved preimage version, rename lineage in `slug_rename_history` and `slug_aliases`, moved slug bindings and purge-tracked stores (`take_proposals`, `open_loops`, `core_edit_notices`), and fail-closed refusal/hold (`tombstone_access_rule`) when an exact page access rule or exact pending coverage protects the tombstone across inline sync (`sync-prepare.ts`), streamed sync (`sync-streamed.ts`), and managed frontmatter repair (`file-repair.ts`, `frontmatter.ts`) (#13015, contributed by @DaCal90).
- Fixed resumed F6 incremental sync attribution in `sync-pass-run.ts` (`awaitInFlight`) and `sync-pass-carried.ts` (`settleCarried`) to record the moved live page id instead of the vacated tombstone id on Markdown renames (#13015, contributed by @DaCal90).
