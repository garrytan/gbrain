**Drop `idx_chunks_embedding_halfvec` and clear stale halfvec state in the manual PostgreSQL dimension-change SQL recipe.**

### Fixed
- **PostgreSQL manual dimension-change recipe** — `embeddingMismatchMessage` now drops `idx_chunks_embedding_halfvec` before `ALTER TABLE content_chunks ALTER COLUMN embedding TYPE vector(N)` and clears non-`opted_out` `search.vector_halfvec_state` rows so re-embedding after a manual dimension change no longer fails with `SQLSTATE 22000` against a stale expression index. For target widths of 2,001–4,000 dimensions, the recipe now points operators to `gbrain embeddings halfvec build` instead of claiming exact-scan fallback.
