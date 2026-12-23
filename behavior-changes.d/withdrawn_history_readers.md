---
kind: fix
---
Reads that return history (`recall` with `include_expired`, `get_page`, `fetch`, `get_versions`, recorded-time reads) now return a withdrawn fact to the brain owner and the trusted local CLI only. Every other caller still gets replaced, lapsed and expired facts under their usual visibility. A page such a caller saves back keeps its withdrawn rows as stored. Nothing stored changes, and no action is needed.
