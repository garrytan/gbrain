---
kind: add
---
put_pages now accepts content_origin (user_said, tool_output or inferred) on each page and as a batch-level default for pages that omit it, with the same checks as put_page. Before, a batch carrying content_origin was refused as an unsupported field, so batched writes could not record where their content came from.
