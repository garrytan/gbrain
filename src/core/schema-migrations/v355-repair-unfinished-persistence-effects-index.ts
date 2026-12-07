import type { Migration } from './types.ts';
import { PERSISTENCE_EFFECT_UNFINISHED_INDEX } from '../persistence/effect-schema.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Re-runs v349 (the partial index on unfinished persistence effects that receipt compaction reads). v349 landed on
// master while this line had already passed 349 (v350-v354), and the runner applies only versions above the stored one
// (src/core/migrate.ts), so a brain at 350 or later never built it, and compaction scanned every persistence effect.
// v349 stays in the registry: a fresh brain and a master brain at 348 or lower still apply it in order. The build is
// IF NOT EXISTS (Postgres CONCURRENTLY outside a transaction, after dropping an INVALID leftover; PGLite inline), so a
// brain that ran v349, and every fresh brain, changes nothing here. DDL only: no column, no backfill.
export const v355: Migration = {
  version: 355,
  name: 'repair_unfinished_persistence_effects_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 355, [PERSISTENCE_EFFECT_UNFINISHED_INDEX]),
};
