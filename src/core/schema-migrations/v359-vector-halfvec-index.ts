import type { Migration } from './types.ts';
import { applyHalfvecChunkIndexMigration } from '../postgres-engine/vector-halfvec-upgrade.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// DEFAULT-290115 / HALFVEC-289839 / AUTOPLAN-290144 (COO 260626340020064256):
// Resource-gated default-ON Postgres expression HNSW index
// `idx_chunks_embedding_halfvec` over `((embedding)::halfvec(D)) halfvec_cosine_ops`.
//
// Omitted from `src/schema.sql` so boot-time schema replay adds zero locks and
// stays safe on pgvector < 0.7.0, PGLite, and opted-out installs. Small warm
// brains whose fp32 HNSW fits inside 50% of `shared_buffers` stay fp32-only;
// fresh 2,001..4,000-dim Postgres installs (where halfvec is the only ANN index)
// or explicit opt-ins build `idx_chunks_embedding_halfvec` CONCURRENTLY in < 5 ms.
// Populated Postgres brains exceeding the cache budget never run blocking
// CREATE INDEX in `initSchema` and never auto-drop `idx_chunks_embedding`:
// v359 records `search.vector_halfvec_state = 'pending'`, and `gbrain upgrade`,
// `gbrain maintain --safe`, or resident maintenance completes
// `CREATE INDEX CONCURRENTLY` under `pg_try_advisory_lock(289839)` after
// fail-closed disk and /dev/shm DSM headroom checks with bounded retries.
export const v359: Migration = {
  version: 359,
  name: 'vector_halfvec_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: async (engine) => {
    await applyHalfvecChunkIndexMigration(engine);
  },
};
