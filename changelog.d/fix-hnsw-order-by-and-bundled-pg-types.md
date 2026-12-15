**Keep Postgres vector searches fast on active fact-lookup queries and add opt-in config types for bundled Postgres.**

### Fixed
- Rewrote five active-fact similarity queries in conflict detection, withdrawal review, post-forget recall, and cross-entity duplicate lookup so Postgres and PGLite can use `idx_facts_embedding_hnsw` with bounded iterative scanning while preserving exact distance thresholds and boundary tie-break order.
- Preserved the expired-fact withdrawal re-queue query's lateral fingerprint filter and cosine floor while keeping its inner distance sort eligible for non-partial HNSW indexes.
- Matched the vector cast type on cross-entity duplicate lookups to the table's actual embedding column (`halfvec` or `vector`) so HNSW scans stay active on modern schemas.

### Added
- Added opt-in `bundled-pg` engine and memory-profile config types plus Postgres-equivalent capability definitions without changing default local PGLite or Postgres engine inference.
