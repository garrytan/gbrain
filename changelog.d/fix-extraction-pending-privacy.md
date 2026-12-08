<!-- behavior-change: extraction_pending_reader_policy -->
**The extraction review queue no longer shows remote readers the names of pages they may not read.**

### Fixed
- `extraction_pending` now applies the same page-read policy as `list_pages` and `get_page`. A remote connection no longer gets the slug, title, type, source or extraction source of a private page, a page under a folder rule or `readable_by` list that does not name it, or a page in an owner-only source, and `count` counts only the pages it may read. The local CLI gets the same rows as before, and a remote owner gets the same pages `list_pages` shows them.
- The queue's read now lives in one typed statement (`listExtractionPendingPages`), where an explicit empty source list reads no rows instead of every source.
