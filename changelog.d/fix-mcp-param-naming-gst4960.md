**Accept fact_id on the forget MCP tool and string arrays on context_pack and delta entities.**

### Fixed
- The `forget` MCP tool now accepts `fact_id` alongside the legacy `id` alias so callers can pass the `fact_id` returned by `recall` directly, rejecting missing or conflicting ids with `invalid_params` while preserving `id` callers and `request_id` replay equivalence.
- The `context_pack` and `delta` MCP tools now accept `entities` as either a string array or a comma-separated string, advertising both shapes via property-level `anyOf` in JSON Schema, trimming whitespace, dropping empty items, preserving commas inside array elements, and rejecting non-string elements cleanly with `invalid_params`.
- `gbrain context-pack --entities` now also accepts JSON string arrays alongside comma-separated strings.

<!-- behavior-change: mcp_param_naming_gst4960 -->
