---
kind: fix
---
An empty or whitespace-only source_id on code_callers, code_callees, code_blast or code_flow now returns invalid_params. The same applies to type on get_backlinks, with or without grouping. Omit the argument to use the usual default.
