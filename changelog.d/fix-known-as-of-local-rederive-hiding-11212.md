---
important: security
---
**Enforce `needs_rederive` and `derived.hidden` suppression across local and remote `known_as_of` and belief-history reads so purged-derived pages stay hidden until re-derived.**

### Fixed
- Enforce `pageTrustForRead` before the local caller branch in `readable()` (`src/core/ops/known-as-of.ts`) so local CLI `get_page` and `get_versions` calls with `known_as_of` (both with and without `include_deleted`) hide derived pages awaiting re-derivation after `delete --purge` or `purge_fact` while preserving local private-page, soft-deleted, and directly purged reads (Reported by @Kkkkkuro, Fixes #11212).
- Filter `needs_rederive` lifetimes and page-level `derived.hidden` cutoffs inside `readPageEvents`, `withBodies`, `livePage`, `backfillSummary`, and `remoteMayRead` (`src/core/belief/page-at-time.ts`), plus `targetSource`, `readAsCaller`, `readHistoricalWithLineAnchor`, `readBeliefHistoryPage`, and `subjectsOf` (`src/core/belief/changes.ts`), closing cross-source, pre-rename, multi-lifetime, and `gbrain beliefs changes` read paths for both local and remote callers.
- Record a `derived_hidden` belief batch note when `hideDerivedRows` soft-deletes derived pages so purges on belief-enabled brains do not emit spurious post-hide `page.deleted` events or trip `preimageGaps` checks.
