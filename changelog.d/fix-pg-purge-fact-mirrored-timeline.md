---
important: data-loss
---
**Purging a fact now also deletes its mirrored timeline entries and verifies zero residue.**

### Fixed
- `purge_fact` now atomically deletes mirrored `timeline_entries` rows referencing purged facts via `detail = 'fact_id=<id>'` (along with associated `trust_proposals` and `write_gate_receipts`), includes them in `derivation_inputs` hiding and confirmation revision binding, and fails loud in `verifyFactPurge` if any mirrored row survives.
