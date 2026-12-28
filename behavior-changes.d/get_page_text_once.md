---
kind: default
---
get_page with include_content: true now gives an agent over MCP the page text once, in content. compiled_truth and timeline, which content already holds, are left out of that answer. Without include_content nothing changes. A client that reads compiled_truth from such a call should read content, call without include_content, or be served with gbrain config set mcp.result_rows full, which keeps every field.
