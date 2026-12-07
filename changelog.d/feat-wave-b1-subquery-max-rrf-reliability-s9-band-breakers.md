**Add opt-in raw per-sub-query MAX-RRF fusion, pure TypeScript decider reliability rollups, an S9-only embedding-model cosine band seam, an internal evidence-card synthesis seam, and pre-commit / bulk-purge safety guards.**

### Added
- Opt-in `search.subquery_fusion` mode (`legacy_sum` default, `max_rrf` opt-in) implementing raw unnormalized per-sub-query MAX-RRF with stable sub-query IDs across lexical and vector arms, bounded salvage concurrency, core-first coverage pooling, and `knobsHash` cache isolation while keeping Voyage `rerank-3-lite` as default.
- Pure TypeScript `decider_reliability` rollup (`gbrain decide receipts --reliability`) over existing `receiptStats`, `slotUsage`, and `recentResolvedModels` aggregates with verbatim bucket quantiles, separate denominators, and zero new engine SQL.
- S9-only per-embedding-model cosine band seam (`decide.slots.conflict.cosine_bands`, defaulting to minimum 0.80 with no upper cap) enforcing `min <= similarity < max` in SQL before `LIMIT 5` without changing `CONFLICT_MIN_COSINE` or post-forget `similar-active` lookups.
- Internal `composeFromEvidenceCards` helper (with deterministic `temperature` and `seed` forwarding through the AI gateway) for fixed-card synthesis evaluation without altering the frozen MCP verbs surface.
- Deterministic pre-commit schema, frontmatter, and provenance validation in dream synthesis postprocessing, plus a `>50%` store-deletion circuit breaker (`bulk_purge_aborted`) with explicit `--allow-bulk-purge` override across bulk purge and prune commands.

### Changed
- Removed unused `classifyAgainstCandidates` dead code from `src/core/facts/classify.ts` while preserving `cosineSimilarity` for all existing callers.
