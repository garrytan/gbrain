---
kind: default
---
Remote MCP search and query responses now stay under 50,000 characters by returning query-relevant excerpts with source attribution and get_page continuation. Explicit whole-document tools (get_page, fetch, get_chunks, assemble_evidence, and explicitly sized recall) now declare _meta["anthropic/maxResultSizeChars"] at 300,000 and return readable multiline JSON. Remote get_backlinks now defaults to 100 rows per page (local CLI keeps 500) with a serialized-size guard advancing next_cursor, and traverse_graph now supports limit and cursor paging while verifying link contexts in bounded 200-origin batches with an explicit degraded notice if verification cannot finish.
