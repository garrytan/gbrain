---
important: data-loss
---
**Bind withdrawn-quote atom retirement to selection-time identity and database-verified extractor provenance.**

### Fixed
- Bound automatic withdrawn-quote atom retirement to the identity hash captured during candidate selection and lock-time eligibility checks so an atom edited, reassigned, or owner-confirmed before lock acquisition is never soft-deleted and instead defers cleanly to the next run.
- Restricted automatic retirement to unedited recorded generation items or database-proven extractor rows without user tags, owner curation, pins, or user-authored annotations, while preserving machine-derived projection and visibility-repair compatibility and protecting multi-collision user-edited fallback slugs.
- Skipped automatic retirement for atoms imported from files (`write_origin.channel = 'import'`) or missing `write_origin` with no generation-ledger, extractor-version, or managed-receipt record so they are never deleted automatically and remain readable; owners can locate any kept or unattributed atom on the brain host via `gbrain list --type atom`, `gbrain search "<phrase>" --type atom`, or the protected-atom notice written to stderr during extraction, and remove it explicitly with `gbrain delete <slug>` if desired.
