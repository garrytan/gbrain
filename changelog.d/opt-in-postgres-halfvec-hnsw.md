---
bump: patch
---

**Enable resource-gated Postgres `halfvec` expression HNSW indexing by default.**
<!-- behavior-change: vector_halfvec_default_on_12957 -->

### Added
- Enable Postgres expression HNSW index `idx_chunks_embedding_halfvec` over `((embedding)::halfvec(D)) halfvec_cosine_ops` by default on resource-eligible Postgres brains running pgvector `0.7.0+` (measured `fp32` HNSW size above 50% of `shared_buffers`, or `2,001..4,000` dimensions where `halfvec` is the only ANN index), keeping `content_chunks.embedding` stored in canonical `fp32` (`vector(D)`) and serving Stage-1 `halfvec` cosine scores (`~1e-3` vs exact `fp32`) while keeping small warm brains `fp32`-only.
- Add migration `v359` and resumable non-blocking `CREATE INDEX CONCURRENTLY` upgrade builder serialized under `pg_try_advisory_lock(289839)` with bounded 3-attempt retry, fail-closed free disk headroom and `/dev/shm` DSM guards (`vector_halfvec_insufficient_disk`, `vector_halfvec_insufficient_shm`), non-blocking `DROP INDEX CONCURRENTLY` zombie sweeps, and zero auto-deletion of existing `idx_chunks_embedding`.
- Add local operator commands `gbrain embeddings halfvec status|build|drop` (with `--dry-run`, `--drop-fp32-index`, `--restore-fp32-index`, `--available-disk-mb`, `--disk-limit-mb`, and `--shm-mb`), explicit opt-out persisted before drop on rollback (`search.vector_halfvec_index = false` / `GBRAIN_VECTOR_HALFVEC_INDEX=0`), schema-replay preservation of compact-only brains even when transiently `INVALID`, and typed `chunks_embedding_halfvec` deferred-ANN recipes across `gbrain migrate embeddings`, `gbrain reindex --vectors`, and `gbrain doctor --only vector_plan`.
