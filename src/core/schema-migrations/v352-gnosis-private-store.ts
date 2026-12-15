import type { Migration } from './types.ts';
import { GNOSIS_PRIVATE_SCHEMA_SQL } from '../gnosis/schema.ts';

/**
 * Isolated synthetic-only Gnosis private store (13 private tables, triggers,
 * pinned-search-path invoker functions, RLS, and pages.body_change_epoch).
 * No schema.sql mirror (like v342/v347): installed via migration so repeat-boot
 * schema replays avoid trigger OID churn. Leaves v351 free for #11807 until
 * slot renumbering.
 */
export const v352: Migration = {
  version: 352,
  name: 'gnosis_private_store',
  idempotent: true,
  sql: GNOSIS_PRIVATE_SCHEMA_SQL,
};
