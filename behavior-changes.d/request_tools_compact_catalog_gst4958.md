---
kind: default
---
Calling request_tools with no arguments now returns a compact catalog grouped by area with a one-line summary per area and plain tool-name arrays instead of per-tool description objects, cutting the default stdio catalog from about 30.6K characters to about 7.1K characters. Pass area to inspect per-tool one-line summaries for one area, detail full for per-tool summaries across every visible area, or tools for full parameter schemas.
