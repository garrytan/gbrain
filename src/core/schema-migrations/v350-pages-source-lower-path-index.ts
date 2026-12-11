import type { Migration } from './types.ts';
import { PAGES_SOURCE_LOWER_PATH_INDEX } from '../persistence/sync-origin.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Windows origin lookups in `assertSyncPageOrigin` (persistence/sync-origin.ts) and
// `assertOriginUnclaimed` (persistence/origin-guard.ts) filter on
// `source_id = $1 AND lower(replace(source_path, chr(92), '/')) = ANY($2::text[])`.
// Neither `pages_live_origin_key (source_id, source_path) WHERE deleted_at IS NULL`
// nor `pages_source_path_idx (source_path)` can satisfy that expression predicate, so
// Postgres fell back to a full sequential scan of `pages` on every synced file on Windows.
// Because `assertSyncPageOrigin` also inspects soft-deleted tombstones, the partial
// predicate omits `deleted_at IS NULL` and keeps only `source_path IS NOT NULL`.
// Postgres builds it CONCURRENTLY outside a transaction, after dropping any INVALID
// leftover; PGLite builds it inline. DDL only: no column, no backfill.
export const v350: Migration = {
  version: 350,
  name: 'pages_source_lower_path_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 350, [PAGES_SOURCE_LOWER_PATH_INDEX]),
};
