import type { Migration } from './types.ts';
import { MANAGED_WRITER_GUARD_FUNCTION_SQL } from '../persistence/writer-guard-schema.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// facts.last_confirmed_at: when the user last said a fact that was already
// saved. Saving a repeat answers `duplicate` and changes nothing else, so a
// preference said again used to age as if it had been said once. NULL for every
// existing fact and every fact said once; created_at keeps the original date.
// facts.confirmed_days: the UTC days it was said again, at most the last 10. The
// session-start list already counts the distinct days a fact was seen on, and one
// row that answers `duplicate` would otherwise show it only the first and the last.
// Migration-only, like every facts column (v045 creates the table).
//
// Database-only, never in the ## Facts fence: a sync updates matching rows in
// place and keeps both, a rebuild of an empty database from the files starts
// without them. They are classified as projection columns for write attribution
// (the claim did not change), and the managed-writer guard lets them change
// outside a coordinated write, as it does retrieval telemetry, so a repeat is
// recorded after the save committed and can never fail it. Only the guard's
// function is replaced: no trigger is re-created and no row is read or written.
export const v361: Migration = {
  version: 361,
  name: 'facts_last_confirmed',
  idempotent: true,
  sql: `
    ALTER TABLE facts ADD COLUMN IF NOT EXISTS last_confirmed_at TIMESTAMPTZ;
    ALTER TABLE facts ADD COLUMN IF NOT EXISTS confirmed_days DATE[];
    CREATE INDEX IF NOT EXISTS idx_facts_confirmed ON facts (source_id, last_confirmed_at DESC)
      WHERE expired_at IS NULL AND last_confirmed_at IS NOT NULL;
    ${MANAGED_WRITER_GUARD_FUNCTION_SQL.trim().replace(/;$/, '')};
  `,
};
