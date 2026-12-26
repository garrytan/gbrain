import type { Migration } from './types.ts';
import { KEPT_PAGES_SCHEMA_SQL } from '../persistence/kept-pages-schema.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Where the nightly cleanup keeps a copy of each deleted page before it erases it (persistence/kept-pages.ts).
export const v362: Migration = {
  version: 362,
  name: 'kept_pages',
  idempotent: true,
  sql: KEPT_PAGES_SCHEMA_SQL,
};
