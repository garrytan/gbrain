---
bump: patch
important: data-loss
---

**Preserve multi-period temporal link history, rejoins, and earliest-start dates in managed manual-link fences.**

### Fixed
- Keyed managed `## Links` fence rows by target, relation type, source, and date range so state relations retain multiple disjoint stints and rejoins, event relations retain distinct occurrence dates, and repeated `add_link` calls preserve the earliest `valid_from` matching unmanaged brains and `buildRelationshipState` (#13059, contributed by @DaCal90).
- Prevented bogus `LINKS_ROW_INVALID` parse-refusal errors on rejoins after closed stints by separating incoming row validation (`LinksFenceInvalidRowError`) and multi-period overlap conflicts (`LinksFencePeriodConflictError`) from malformed stored-fence refusals (`LinksFenceRewriteRefusal`).
- Deduplicated projected `links` table rows per target, relation type, and source while projecting every period's transitions, reconstructed multi-period rows when a dropped fence is rebuilt from attributed statements, and primed pack-declared temporal relation semantics in both `prepareManualLinkMutation` and `prepareCanonicalProjections` so unprimed workers and `memory_propose` link approvals apply pack rules accurately.
