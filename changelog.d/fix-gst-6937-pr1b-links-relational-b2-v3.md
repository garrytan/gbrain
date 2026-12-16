**Add cutoff-aware and visibility-isolated primitives across entity resolution, link validity, relational recall, think gather, and held-file reads.**

### Added
- Extended the shared entity resolver in `src/core/entities/resolve.ts` with strict UTC temporal cutoffs, privacy and ACL filtering, trust floors, live read policy checks, and fail-closed Rust guards while preserving retirement chains, alias origin precedence, and private title shadowing for internal world fact inference.
- Added `temporalRelationshipFilterSql` and shared strict UTC ISO-8601 timestamp helpers in `src/core/link-validity.ts` with caller-visibility parity against cached `link_relationships` scopes, exact state and event evaluation across years `0001` through `9999`, and parameterized pack link types.
- Added cutoff-aware relational fanout, multi-hop chain traversal, pre-LIMIT takes search, frontier-deduplicated graph traversal, and policy-checked anchor resolution in `src/core/search/relational-recall.ts`, honoring `graph.edge_validity`, take-level trust eligibility, and restricted Postgres reader roles.
- Wired `since`, `until`, `beforeDate`, `afterDate`, and caller-scoped temporal windows across all five `runGather` streams in `src/core/think/gather.ts` with clamped window floors and policy-filtered anchor hydration.
- Added UTC-normalized cutoff filtering and cutoff-keyed request caching to `readHeldCoverage`, `readHeldPages`, and `stampHeldHits` in `src/core/persistence/held-reads.ts`. Caller wiring in hybrid search, `runThink`, and search operations ships in follow-up integration PRs.
