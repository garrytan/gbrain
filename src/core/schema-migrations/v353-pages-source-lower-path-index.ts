import type { Migration } from './types.ts';
import { PAGES_SOURCE_LOWER_PATH_INDEX } from '../persistence/sync-origin.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// #11202: on Windows, assertSyncPageOrigin (src/core/persistence/sync-origin.ts),
// assertOriginUnclaimed (src/core/persistence/origin-guard.ts), and managed sync's
// origin_pages_folded read match pages.source_path via
// `lower(replace(source_path, chr(92), '/')) = ANY($2::text[])`. Neither
// pages_live_origin_key nor pages_source_path_idx covers that expression, so
// every synced file sequentially scanned public.pages twice. Omitting
// `deleted_at IS NULL` from the partial predicate lets one compact index serve
// both tombstone-inclusive origin checks and live-only claim checks, and
// PostgreSQL proves `source_path IS NOT NULL` under generic prepared plans
// because lower, replace, and = ANY are strict. Postgres builds the index
// CONCURRENTLY outside a transaction, after dropping any INVALID leftover;
// PGLite builds it inline. schema.sql leaves it out because schema.sql replays
// on every boot, where a plain CREATE INDEX would block page writes. While
// another session's CONCURRENTLY build is still running, the migration fails
// without recording itself applied so the next upgrade rechecks it.
export const v353: Migration = {
  version: 353,
  name: 'pages_source_lower_path_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 353, [PAGES_SOURCE_LOWER_PATH_INDEX]),
};
