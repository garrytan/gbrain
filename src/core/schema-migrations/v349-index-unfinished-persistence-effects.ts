import type { Migration } from './types.ts';
import { PERSISTENCE_EFFECT_UNFINISHED_INDEX } from '../persistence/effect-schema.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// #11043: receipt compaction's candidate listing checks
// `NOT EXISTS (SELECT 1 FROM persistence_effects e WHERE e.request_id=r.id AND e.state<>'committed')`.
// Without a partial index on unfinished effects, Postgres fell back to a full sequential scan of
// persistence_effects (hundreds of thousands of committed rows) on every compaction tick.
// Postgres builds it CONCURRENTLY outside a transaction, after dropping any INVALID leftover;
// PGLite builds it inline. DDL only: no column, no backfill.
export const v349: Migration = {
  version: 349,
  name: 'index_unfinished_persistence_effects',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 349, [PERSISTENCE_EFFECT_UNFINISHED_INDEX]),
};
