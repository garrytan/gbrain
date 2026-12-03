**Every mutating MCP tool now declares an explicit boolean `destructiveHint` annotation so MCP clients can distinguish strictly additive writes from destructive or mixed-mode operations.**

<!-- behavior-change: mcp_destructive_hint_gst4935 -->

### Fixed
- Added explicit per-operation `destructive` metadata for every mutating operation and derived `annotations.destructiveHint` in MCP tool definitions (and curated write annotations) so strictly additive and restorative tools such as `append_page`, `add_tag`, `add_timeline_entry`, `restore_page`, `takes_add`, `memory_write`, and `policy_reserve` declare `destructiveHint` as `false` instead of inheriting the MCP `true` default, while destructive deletes, purges, withdrawals, removals, cancellations, overwrites, and mixed-mode tools declare `true`.
- Kept read-only tools at `readOnlyHint` `true` without `destructiveHint` per the MCP ToolAnnotations specification, matching `idempotentHint`, and added contract tests guaranteeing every mutating operation emits an explicit boolean `destructiveHint` matching its metadata.
