---
bump: patch
important: data-loss
---

**Preserve multi-period temporal link history, rejoins, and earliest-start dates in managed manual-link fences.**

### Fixed
- Keyed managed `## Links` fence rows by target, relation type, source, and date range so state relations retain multiple disjoint stints and rejoins, event relations retain distinct occurrence dates, and repeated `add_link` calls preserve the earliest `valid_from` matching unmanaged brains and `buildRelationshipState` (#13059, contributed by @DaCal90).
- Prevented bogus `LINKS_ROW_INVALID` parse-refusal errors on rejoins after closed stints by separating incoming row validation (`LinksFenceInvalidRowError`) and multi-period overlap conflicts (`LinksFencePeriodConflictError`) from malformed stored-fence refusals (`LinksFenceRewriteRefusal`).
- Deduplicated projected `links` table rows per target, relation type, and source while projecting every period's transitions, refused dropped-fence rebuilds with `link_dates_unattributed` when stored dated statements represent multiple periods, overlapping pairs, history gaps, or unverified row boundaries, and enforced pack-declared temporal relation semantics across admission, `memory_propose`, `prepareManualLinkMutation`, `prepareCanonicalProjections`, and `sweepStaleRelationships` so unprimed workers fail closed (refusing link mutations that rewrite or rebuild pages carrying drifted stored temporal link types under default fallback) instead of silently reinterpreting custom temporal verbs.
