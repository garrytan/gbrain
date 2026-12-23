---
important: data-loss
---
**Page purge no longer tombstones claims that still live on another page, and managed 72-hour retention purges keep ontology observations about other live people.**

### Fixed
- Skip writing `fact_purges` tombstones (and purge-mirror fact entries) during explicit `delete --purge` when another live, non-rederive-marked fact row outside the purged page still states the same claim for the same source, visibility, and covered subject, and run page fact tombstoning after `scrubDerivedPageFacts` so purely derived copies scrubbed from other pages do not falsely suppress tombstones. Previously, purging a chat or note that duplicated a fact saved on a person's page caused reads to strip the fact, subsequent edits to drop it from disk, and `remember` to refuse it with `purged_content`.
- Exclude ontology observations (`dimension IS NOT NULL AND row_num IS NULL`) about another entity (`entity_slug IS DISTINCT FROM slug`) from managed 72-hour retention purge sweeps, claim scans, and referenced derivation-input walks so expiring a provenance note keeps those observations intact (matching unmanaged `expireFactsOfGonePages` on provenance expiry).
