**Keep MCP responses within host inline size limits, serialize whole-document reads as multiline JSON, and verify graph link contexts in bounded 200-origin batches.**

<!-- behavior-change: mcp_compact_delivery_and_graph_batching_13137 -->

### Fixed
- Compact remote MCP `search` and `query` responses to stay cleanly under 50,000 UTF-16 characters by extracting query-relevant excerpts around matched terms while preserving transcript quote fences, source attribution, and `get_page` continuation anchors.
- Declare `_meta["anthropic/maxResultSizeChars"]` (300,000) and emit readable multiline JSON on whole-document retrieval tools (`get_page`, `fetch`, `get_chunks`, `assemble_evidence`, and explicitly sized `recall`) with bounded ceiling guards and portable cursor/line continuation.
- Lower remote MCP `get_backlinks` default `limit` to 100 (keeping local CLI at 500) and enforce a serialized-size guard advancing `next_cursor` (or `cursor` for `group: "page"`) cleanly across both edge and grouped listings.
- Verify link contexts in bounded batches of at most 200 distinct origin pages (`LINK_CONTEXT_PAGE_BOUND`) with deterministic `traverse_graph` `limit`/`cursor` paging, SQL-level origin privacy filtering, and an explicit `link_context_verification_incomplete` degraded notice when verification cannot finish.
