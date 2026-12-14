---
kind: fix
---
Passing an explicit blank or whitespace-only source_id to code_callers, code_callees, code_blast or code_flow (direct calls and whitespace-only tool calls), or a blank or whitespace-only type to get_backlinks (CLI --type flags, direct calls and whitespace-only tool calls) in link-row or grouped-page mode, now returns invalid_params instead of widening the read. MCP empty-string optional-parameter normalization for read operations remains unchanged; omit the argument to use the usual default.
