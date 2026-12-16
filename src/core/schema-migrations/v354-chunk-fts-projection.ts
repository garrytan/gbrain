import type { Migration } from './types.ts';
import { applyChunkFtsMigration } from '../postgres-engine/chunk-fts-schema.ts';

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
    await applyChunkFtsMigration(engine);
  },
};
