import type { Migration } from './types.ts';
import {
  CHUNK_FTS_SCHEMA_VERSION,
  CHUNK_FTS_STATE_KEY,
  CHUNK_FTS_VERSION_KEY,
} from '../search/chunk-fts-config.ts';
import {
  CHUNK_FTS_INLINE_THRESHOLD,
  installChunkFtsSchemaObjects,
} from '../search/chunk-fts-schema.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// OREGON-281393 PR D1 (GST-7032 Bucket B + GST-2558 + GST-7028 Win 2):
// Postgres-only skinny visibility-free `chunk_fts` projection table + 2 tiny
// C-level WHEN triggers (zero `sources` trigger, zero privacy booleans, native
// `ON DELETE CASCADE` FK, `STORAGE MAIN, COMPRESSION lz4` with `pglz` fallback).
//
// Omitted from `src/schema.sql` so boot-time schema replay adds zero locks.
// On populated brains (> 25,000 chunks), `v354` finishes inside `initSchema()`
// in < 150 ms leaving `search.chunk_fts_state = 'pending'`, and the out-of-band
// direct-connection builder (`gbrain repair chunk-fts --apply`, `gbrain maintain
// --safe`, resident maintenance) completes backfill + `CREATE INDEX CONCURRENTLY
// idx_chunk_fts_l8b` outside advisory lock 42. Empty and small brains
// (`<= 25,000` chunks) finish inline so fresh installs never strand in `pending`.
// Legacy `idx_chunks_search_vector` stays untouched in PR D1 for < 1 ms routing
// reversal (`search.use_chunk_fts = 'off'`).
export const v354: Migration = {
  version: 354,
  name: 'chunk_fts_projection',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: async (engine) => {
    if (engine.kind !== 'postgres') return;

    await installChunkFtsSchemaObjects(engine);

    // Seed projection version & initial state without clobbering an already-ready install.
    await engine.executeRaw(
      `INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
      [CHUNK_FTS_VERSION_KEY, CHUNK_FTS_SCHEMA_VERSION],
    );
    await engine.executeRaw(
      `INSERT INTO config (key, value) VALUES ($1, 'pending') ON CONFLICT (key) DO NOTHING`,
      [CHUNK_FTS_STATE_KEY],
    );

    const currentState = await engine.getConfig(CHUNK_FTS_STATE_KEY);
    if (currentState === 'ready') {
      const [valid] = await engine.executeRaw<{ ok: boolean }>(
        `SELECT COALESCE((SELECT indisvalid FROM pg_catalog.pg_index WHERE indexrelid = pg_catalog.to_regclass('idx_chunk_fts_l8b')), false) AS ok`,
      );
      if (valid?.ok) return;
    }

    // Small and fresh brains (<= 25,000 indexed chunks) complete inline; large brains stay
    // 'pending' so initSchema finishes in <150 ms and never hits the migration statement timeout.
    const [probe] = await engine.executeRaw<{ n: number }>(
      // chunk-visibility-ok: bounded count check for inline-vs-async migration threshold; no rows returned
      `SELECT count(*)::int AS n FROM (
         SELECT 1 FROM content_chunks WHERE search_vector IS NOT NULL LIMIT $1::int
       ) c`,
      [CHUNK_FTS_INLINE_THRESHOLD + 1],
    );
    if (Number(probe?.n ?? 0) <= CHUNK_FTS_INLINE_THRESHOLD) {
      const { buildChunkFtsProjection } = await import('../search/chunk-fts-builder.ts');
      await buildChunkFtsProjection(engine, { skipLock: true });
    }
  },
};
