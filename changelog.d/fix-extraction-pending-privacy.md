<!-- behavior-change: extraction_pending_reader_policy -->
**The extraction review queue no longer shows remote readers the names of pages they may not read.**

### Fixed
- `extraction_pending` applies the caller's page-read policy, the one `list_pages` and `get_page` apply: a remote connection no longer gets the slug, title, type, source or extraction source of a private page, a page under a folder rule or `readable_by` list that does not name it, or a page in an owner-only source, and `count` counts only the pages it may read. The owner and the local CLI get the same rows as before.
- The queue's read now lives in one typed statement (`listExtractionPendingPages`), where an explicit empty source list reads no rows instead of every source.
