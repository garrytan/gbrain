---
kind: default
---
MCP HTTP request-log retention (cycle.purge.mcp_request_log_retention_days) now defaults to 90 days instead of off, so the request log stops growing without limit. Rows older than 90 days are pruned in bounded batches during the cycle purge phase (or hourly inside a live PGLite serve) while per-client lifetime totals stay exact in mcp_request_log_rollup and surface, memory-setting, and access audit rows are kept forever. The 30-day minimum window still applies. Set gbrain config set cycle.purge.mcp_request_log_retention_days off (or 0) if you need to keep raw request rows indefinitely.
