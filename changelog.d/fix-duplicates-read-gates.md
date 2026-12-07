**The possible-duplicates review list no longer shows pages that search hides.**

### Fixed
- `extraction_pending` with `include: possible_duplicates` read entity names from every live page of the source. A remote caller could see the slug, title and aliases of a page that every other read surface hides, as a flagged row or as a near match. This held for a page marked in `needs_rederive`, a quarantined page, a page whose text projection is not served yet, and a page in an archived source. The entity-name read now applies the same gates as search, for remote callers and the local owner alike. Soft-deleted pages were already left out and stay left out.
