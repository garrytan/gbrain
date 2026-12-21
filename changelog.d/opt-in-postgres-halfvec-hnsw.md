---
bump: patch
---

**Add opt-in Postgres `halfvec` expression HNSW indexing with bounded exact `fp32` reranking.**

### Added
- Add opt-in Postgres expression HNSW index `idx_chunks_embedding_halfvec` over `((embedding)::halfvec(D)) halfvec_cosine_ops` while keeping canonical `content_chunks.embedding` stored in `fp32` (`vector(D)`), off by default.
- Add local operator commands `gbrain embeddings halfvec status|build|drop` (with `--dry-run`, `--drop-fp32-index`, and `--restore-fp32-index`) and config knobs `search.vector_halfvec_index` (default `false`, env `GBRAIN_VECTOR_HALFVEC_INDEX`) and `search.vector_halfvec_rerank_limit` (default `100`, range `20..500`, env `GBRAIN_VECTOR_HALFVEC_RERANK_LIMIT`).
- Add typed `chunks_embedding_halfvec` deferred-ANN recipe in `embedding-ann-build.ts` so `gbrain migrate embeddings`, `gbrain reindex --vectors`, and `gbrain doctor --only vector_plan` handle expression HNSW indexes safely across Postgres `pg_get_indexdef` round-trips, interrupted concurrent builds, and rollbacks.
