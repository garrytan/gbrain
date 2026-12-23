import type { Migration } from './types.ts';
import { LIBRARIES_SCHEMA_SQL } from '../libraries/schema.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Reference Libraries (Alexandria) Wave 0: read-only reference library registry,
// per-principal grant ledger with cross-process access/disconnect epochs, and
// Brain-Host session taint watermarks for revocation-safe history exclusion.
export const v360: Migration = {
  version: 360,
  name: 'libraries',
  idempotent: true,
  sql: LIBRARIES_SCHEMA_SQL,
};
