---
kind: fix
---
Passing an explicit blank or whitespace-only source_id to code_callers, code_callees, code_blast or code_flow, or a blank or whitespace-only type to get_backlinks in link-row or grouped-page mode, now returns invalid_params instead of widening the read. Omit the argument to use the usual default.
