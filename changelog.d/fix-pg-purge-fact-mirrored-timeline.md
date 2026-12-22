---
important: data-loss
---
**Purging a fact now also deletes its mirrored timeline entries, refreshes page search vectors, replays across backup restores, and reports the purge incomplete while a page's text still carries the entry.**

### Fixed
- `purge_fact` and restore-time fact-purge replay (`purge-mirror`) now atomically delete mirrored `timeline_entries` rows referencing purged facts via `detail = 'fact_id=<id>'` (along with associated `trust_proposals` and `write_gate_receipts`), refresh `pages.search_vector` on affected pages, include mirrored rows in `derivation_inputs` hiding and confirmation revision binding, and fail loud in `verifyFactPurge` if any mirrored row survives.
- A purge no longer reports success while the bullet of a mirrored timeline entry (a line reading `fact_id=<id>`) is still in a live page's text, inline or segmented. The receipt, a replay and `gbrain forget --purge --status` report `incomplete` (exit 75) and name the pages, and a dry run names them before you confirm. Purge does not edit that text yet, so remove the entry from each named page and run `--status` again.

### Known limits
- Deleting the entry's text is not finished in this change and stays open. A follow-up will remove bullets explicitly linked by `fact_id=<id>` from page text, saved versions, search chunks and page files, with exact id matching only.
