---
bump: patch
important: data-loss
---

**Fix silent page-data loss when managed sync renames a live Markdown file onto a soft-deleted tombstone slug.**

### Fixed
- Prioritized live Git renames (including inexact edited renames, working-tree moves, held renames, user-deleted tombstones, and claim-routed tombstones) over soft-deleted tombstone revival in managed sync discovery (`src/core/persistence/sync-discovery.ts`) and pass execution (`src/core/persistence/sync-pass-run.ts`, `src/core/persistence/sync-pass-apply.ts`, `src/core/persistence/sync-run.ts`) while deferring rename-origin deletes whose destination is still in-flight and excluding code and image paths (#13015, contributed by @DaCal90).
- Added `src/core/persistence/sync-rename-tombstone.ts` to vacate a soft-deleted destination tombstone onto its purge-style slug (`<slug>~purged-<id>`) with `source_path = NULL`, a saved preimage version, rename lineage in `slug_rename_history` and `slug_aliases`, moved slug bindings and purge-tracked stores (`take_proposals`, `open_loops`, `core_edit_notices`), and fail-closed refusal/hold (`tombstone_access_rule`) when an exact page access rule or exact pending coverage protects the tombstone across inline sync (`sync-prepare.ts`), streamed sync (`sync-streamed.ts`), and managed frontmatter repair (`file-repair.ts`, `frontmatter.ts`) (#13015, contributed by @DaCal90).
- Fixed resumed F6 incremental sync attribution in `sync-pass-run.ts` (`awaitInFlight`) and `sync-pass-carried.ts` (`settleCarried`) to record the moved live page id instead of the vacated tombstone id on Markdown renames (#13015, contributed by @DaCal90).
- Undoing a rename brings the deleted page back with everything saved on it. A page is left deleted at its old name while its file lives on at another page after an older gbrain synced a rename onto a deleted name, and after a rename that replaced another note (`git mv -f`). Renaming the file back to the old name now revives that page and deletes the one at the newer name, instead of moving the newer page over it and leaving the older one to the purge; `gbrain sync --dry-run` counts it the same way (#13015).
- Marked live pages referencing a vacated destination tombstone stale (`links_extracted_at = NULL`, plus `page_mention_state.mention_revision = NULL` for mention links) inside `vacateTombstoneForRename` so managed sync's link tail and `gbrain extract --stale --catch-up` immediately repoint backlinks onto the renamed live page and preserve them across retention purges (#13015, reported by @DaCal90).
