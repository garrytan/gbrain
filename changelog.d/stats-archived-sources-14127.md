**`gbrain stats` and `get_stats` count only pages in unarchived sources, and report pages in archived sources on a separate line and field.**

### Fixed
- The unscoped `get_stats` totals (pages, chunks, embedded chunks, links, tags, timeline entries, and pages by type) leave out archived sources, matching `stats --by source` and every read. `archived_page_count` (CLI `Archived:`) reports the live pages in archived sources separately. An explicit source scope still counts that source's pages, archived or not.
- The opt-in old Rust engine still counts archived pages and has no `archived_page_count`; this fix covers the TypeScript engines only.

<!-- behavior-change: stats_archived_sources_14127 -->
