---
kind: fix
---
The forget MCP tool now accepts fact_id alongside its legacy id parameter, rejecting missing or conflicting values with invalid_params while keeping existing id callers and request_id replay working unchanged. The context_pack and delta MCP tools now accept entities as either an array of strings or a comma-separated string, trimming whitespace, dropping empty entries, and rejecting non-string array elements with invalid_params.
