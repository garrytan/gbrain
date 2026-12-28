---
kind: default
---
An agent's search, query and recall answers over MCP now fit what Claude Code and Codex show: at most 24,000 bytes, or 45,000 when the call names a size such as limit or token_budget. Rows come best first, and a line names the pages that did not fit with the call that returns them (the same call with cursor "rows:n"). A recall that names a size used to have no limit, so a client that reads every row in one answer should follow that line. Set the size with gbrain config set mcp.answer_bytes <n>; 0 never cuts. gbrain's own CLI and hosts with mcp.result_rows set to full read whole answers as before.
