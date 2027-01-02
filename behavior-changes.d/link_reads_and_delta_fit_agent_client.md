---
kind: default
---
An agent's get_links, get_backlinks, traverse_graph and delta answers over MCP now fit what Claude Code and Codex show, at most 45,000 bytes. They used to hold every row up to the limit, often over 100,000 bytes, and the agent then got a file path or a text with its middle cut out. The link reads and delta go on with the cursor they return; a walk shows its nearest links first and says how many there are. A client that expects limit rows in one answer should follow the cursor. gbrain config set mcp.answer_bytes 0 never cuts. gbrain's own CLI and hosts with mcp.result_rows set to full read whole answers as before.
