---
important: security
---
**Enforce `needs_rederive` and `derived.hidden` suppression across local and remote `known_as_of` and belief-history reads so purged-derived pages stay hidden until cleanly re-derived.**

### Fixed
- Enforce `pageTrustForRead` before the local caller branch in `readable()` (`src/core/ops/known-as-of.ts`) so local CLI `get_page` and `get_versions` calls with `known_as_of` (both with and without `include_deleted`) hide derived pages awaiting re-derivation after `delete --purge` or `purge_fact` and apply `min_trust` / trust-filter floors consistently with current-time `get_page`, while preserving local private-page, soft-deleted, and directly purged reads (Reported by @Kkkkkuro, Fixes #11212).
- Keep page-level `derived.hidden` cutoffs closed through the first clean non-deleted publication (`page.published`, or non-`restore_page` `page.restored`) across `page-at-time.ts`, `history.ts`, `known-as-of.ts`, and `get-page-body.ts`, so pre-purge history, legacy post-hide `page.deleted` rows, and post-hide coverage-restart baselines stay hidden after same-lifetime re-derivation, and scoped local federated misses return `page_not_found` instead of falling back to `default`.
- Persist cross-source `derived.hidden` cutoffs in each derived row's owning source during `delete --purge`, `purge_fact`, and restore replay, stamp each `derived.hidden` event with the post-hide stream `state_hash` so drift scans report zero drift, and skip spurious post-hide `page.deleted` emissions without exempting live `needs_rederive` pages from doctor preimage-gap checks.
