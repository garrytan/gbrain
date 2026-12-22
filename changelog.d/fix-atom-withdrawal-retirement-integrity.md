---
important: data-loss
---
**Bind withdrawn-quote atom retirement to selection-time identity and database-verified extractor provenance.**

### Fixed
- Bound empty-rescan atom retirement to the identity hash captured during candidate selection so an atom edited or reassigned before lock acquisition is never soft-deleted and instead defers cleanly to the next run.
- Restricted approved atom retirement to recorded generation items or database-proven extractor rows, protecting hand-written and user-edited atom pages across unmanaged and managed rescans while retiring legacy extractor atoms across persistence-mode transitions.
