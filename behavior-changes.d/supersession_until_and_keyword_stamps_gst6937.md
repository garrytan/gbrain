---
kind: fix
---
Temporal until bounds now filter supersession traversal and canonical hydration across hybrid search, exact-lookup identity resolution, and keyword-mode supersession stamping, so historical queries resolve the page that was active at the cutoff rather than a newer revision. Exact keyword searches now stamp terminal superseded and superseded_by metadata without reordering rows. When a supersession walk hits the 8-hop or 64-node bound, search fails closed on promotion and reports supersede_chain_truncated with reason bounds_exceeded instead of supersede_check_failed.
