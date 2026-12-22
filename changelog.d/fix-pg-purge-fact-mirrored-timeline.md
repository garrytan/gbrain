---
important: data-loss
---
**Purging a fact now also deletes its mirrored timeline entries, refreshes page search vectors, replays across backup restores, and verifies zero residue.**

### Fixed
- `purge_fact` and restore-time fact-purge replay (`purge-mirror`) now atomically delete mirrored `timeline_entries` rows referencing purged facts via `detail = 'fact_id=<id>'` (along with associated `trust_proposals` and `write_gate_receipts`), refresh `pages.search_vector` on affected pages, include mirrored rows in `derivation_inputs` hiding and confirmation revision binding, and fail loud in `verifyFactPurge` if any mirrored row survives.
