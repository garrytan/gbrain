**Bounded aggregate keyword-path and per-outcome arm attribution telemetry in search_stats without schema changes or search behavior changes.**

### Added
- Recorded Postgres keyword execution path (`chunk_fts` vs `legacy`) and normalized closed-enum routing reasons before SQL execution, separating pre-SQL path registration from post-SQL terminal outcomes (`ok`, `timeout`, `skipped_after_timeout`, `error`) while leaving non-Postgres engines free of misleading Postgres `legacy` counts.
- Computed joint per-request `outcome_cause` rollups for `recovered`, `partial_degraded`, and `failed` searches binding contributing arm(s), executed keyword path, vector fallback progression, and sanitized error class before aggregation into `search_telemetry`.
- Exposed structured `keyword_paths`, `keyword_outcomes`, and `outcome_causes` rollups on `search_stats` (`outcomes`) with glossary entries in `SEARCH_STATS_METRIC_GLOSSARY` and concise CLI summaries.
