import type { Migration } from './types.ts';
import { clearMarkedTakeEmotionalWeightSql, rehomeNeedsRederiveSql } from '../facts/purge-schema.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// #10924: re-runs v348's repair. v348 landed on master while this line had already passed 348 (v350-v353), and the
// runner applies only versions above the stored one (src/core/migrate.ts), so a brain at 350 or later never ran v348.
// This moves every mark still filed under another source to the source of the row it names, and clears the cached
// emotional_weight of a page that owns a marked take. v348 stays in the registry: a fresh brain and a master brain at
// 347 or lower still apply it in order. Both statements touch only marks still filed under another source, so a brain
// that ran v348 changes nothing here.
export const v354: Migration = {
  version: 354,
  name: 'repair_needs_rederive_source_id',
  idempotent: true,
  sql: `WITH rehomed AS (${rehomeNeedsRederiveSql()} RETURNING 1) ${clearMarkedTakeEmotionalWeightSql()}`,
};
