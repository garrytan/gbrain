**Keep Postgres vector searches fast on six fact-lookup queries and add opt-in config types for bundled Postgres.**

### Fixed
- Rewrote six fact-similarity queries in conflict detection, withdrawal review, post-forget recall, and cross-entity duplicate lookup so Postgres can use its HNSW vector index instead of sorting whole tables, while preserving exact distance thresholds and tie-break order.
- Matched the vector cast type on cross-entity duplicate lookups to the table's actual embedding column (`halfvec` or `vector`) so HNSW scans stay active on modern schemas.

### Added
- Added opt-in `bundled-pg` engine and memory-profile config types plus Postgres-equivalent capability definitions without changing default local PGLite or Postgres engine inference.
