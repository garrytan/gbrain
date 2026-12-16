**Enforce temporal cutoff and visibility isolation across entity resolution, link validity, relational recall, think gather, and held-file signals.**

### Fixed
- Added cutoff, privacy, ACL, trust, and live read policy filtering to the shared entity resolver in `src/core/entities/resolve.ts`, preserving retirement chains, alias origin precedence, title shadowing, and Rust fail-closed behavior.
- Added cutoff-aware `temporalRelationshipFilterSql` in `src/core/link-validity.ts` with caller-visibility parity against cached `link_relationships` scopes, exact `buildRelationshipState` / `statusAt` / `edgeMatchesTemporal` evaluation, and support for calendar years `0001` through `9999`.
- Routed relational recall seed resolution in `src/core/search/relational-recall.ts` through the shared cutoff-aware entity resolver, propagated `asOf` and temporal bounds into hydration and chains, and kept Rust fail-closed enforcement.
- Propagated `since`, `until`, `beforeDate`, `afterDate`, and caller-scoped temporal windows across all five `runGather` streams in `src/core/think/gather.ts`.
- Made `readHeldCoverage`, `readHeldPages`, and `stampHeldHits` in `src/core/persistence/held-reads.ts` cutoff-aware with cutoff-keyed request caching so post-cutoff holds never leak into historical reads.
