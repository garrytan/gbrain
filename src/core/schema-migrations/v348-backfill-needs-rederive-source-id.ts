import type { Migration } from './types.ts';
import { clearMarkedTakeEmotionalWeightSql, rehomeNeedsRederiveSql } from '../facts/purge-schema.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// #10924: a purge used to file the needs_rederive mark of a derived row in another source under the purged input's
// source. needs_rederive.source_id cascades from sources, so deleting that source removed the mark and the hidden row
// became readable again. This moves every such mark to the source of the row it names (facts/purge-schema.ts
// rehomeNeedsRederiveSql). A mark whose row is gone, or whose derived_id is not a row id, keeps its source. Re-running
// it touches only marks still filed under another source.
export const v348: Migration = {
  version: 348,
  name: 'backfill_needs_rederive_source_id',
  idempotent: true,
  sql: `WITH rehomed AS (${rehomeNeedsRederiveSql()} RETURNING 1) ${clearMarkedTakeEmotionalWeightSql()}`,
};
