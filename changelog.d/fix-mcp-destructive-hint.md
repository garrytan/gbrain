**Every mutating MCP tool now declares an explicit boolean `destructiveHint` annotation so MCP clients can distinguish additive writes from destructive or overwriting operations.**

<!-- behavior-change: mcp_destructive_hint_gst4935 -->

### Fixed
- Added explicit per-operation `destructive` metadata for every mutating operation and derived `annotations.destructiveHint` in MCP tool definitions (and curated write annotations) so additive writes such as `remember`, `capture`, `add_link`, `add_tag`, `append_page`, and `add_timeline_entry` declare `destructiveHint` as `false` instead of inheriting the MCP `true` default, while destructive deletes, purges, withdrawals, removals, cancellations, and overwrites declare `true`.
- Kept read-only tools at `readOnlyHint` `true` without `destructiveHint` per the MCP ToolAnnotations specification, matching `idempotentHint`, and added contract tests guaranteeing every mutating operation emits an explicit boolean `destructiveHint` matching its metadata.
