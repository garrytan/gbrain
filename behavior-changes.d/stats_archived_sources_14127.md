---
kind: fix
---
`gbrain stats` and `get_stats` now count only pages in unarchived sources, so the total matches `gbrain stats --by source` and every read. Pages in archived sources appear on a separate `Archived:` line and in the `archived_page_count` JSON field. A script or tool that expected archived sources' pages, chunks, links, tags and timeline entries in the brain-wide totals should add `archived_page_count` for pages.
