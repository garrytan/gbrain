<!-- behavior-change: mcp_recall_inline_budget_gst5567 -->
**Keep default remote MCP `recall` responses within a 23 KB inline byte budget so Claude Code and other agent harnesses read top-ranked recall hits inline without spilling to disk.**

### Fixed
- Added an inline UTF-8 JSON payload budget in `src/mcp/recall-inline-budget.ts` wired into shared MCP dispatch (`src/mcp/dispatch.ts`) so remote `recall` calls without explicit sizing stay within 23,000 bytes (cutting realistic 50-hit starter-mode payloads from ~144 KB to ~22.8 KB) while preserving rank order, quote fences, redaction markers, UTF-16 surrogate pairs, and `RESPONSE_SCHEMAS.recall` compliance.
- Compact oversized page chunk excerpts with rank-tiered caps (1,200 characters for ranks 1–5, 500 characters for lower ranks), pack `facts` and `results` with 35%/65% dual-arm fair share plus spillover, prune `facts_groups` and `entity_unspecified` to kept facts, and attach `truncated`, `total_available`, `inline_budget`, and callable-aware drill-down hints.
- Keep responses already within 23,000 bytes byte-identical and bypass inline compaction whenever the caller passes `limit`, `budget_tokens`, `max_chars`, or `return_unit`, calls through the local or thin CLI, or sets `mcp.result_rows` to `full`.
