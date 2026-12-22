---
important: data-loss
---
**Bind withdrawn-quote atom retirement to selection-time identity and database-verified extractor provenance.**

### Fixed
- Bound automatic withdrawn-quote atom retirement to the identity hash captured during candidate selection and lock-time eligibility checks so an atom edited, reassigned, or owner-confirmed before lock acquisition is never soft-deleted and instead defers cleanly to the next run.
- Restricted automatic withdrawn-quote atom retirement to unedited recorded generation items or database-proven extractor rows without user tags, owner curation, pins, or non-bootstrap annotations, protecting hand-written and user-edited atom pages across unmanaged and managed rescans while retiring legacy extractor atoms across persistence-mode transitions and non-empty rescans.
