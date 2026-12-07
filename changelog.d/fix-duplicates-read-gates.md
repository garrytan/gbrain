**The possible-duplicates review list no longer shows pages that are held for re-derivation.**

### Fixed
- `extraction_pending` with `include: possible_duplicates` read entity names from every live page, including pages marked in `needs_rederive`. A remote caller could see the slug, title and aliases of such a page, as a flagged row or as a near match. The entity-name read now applies the same `needs_rederive` gate as every other read surface, for remote callers and the local owner alike. Soft-deleted pages were already left out and stay left out.
