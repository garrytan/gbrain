---
kind: breaking
exception: security
---
Over MCP, saving a page without naming a source is now refused when the page is a private page in another source that the caller can read. Before, the save made a second, open page with the same name in the shared source. The refusal names the source. To change the private page, send the same call with `source_id` set to that source, over a connection that may write there. To make a separate page on purpose, pass the shared source as `source_id`. Saves of open pages work as before.
