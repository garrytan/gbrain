import type { Migration } from './types.ts';
import { PERSISTENCE_REQUEST_ATOM_RUN_INDEX, PERSISTENCE_REQUEST_PASS_INDEX } from '../persistence/schema.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Three reads of managed brains filtered on a JSON key no index held:
// - atom discovery and the extract_atoms backlog count (GST-4137) test every page against
//   the managed-atoms checkpoints by `completed_keys->0->>'pageId'`, which scanned every
//   checkpoint once per page (0.8 s at 2,000 pages, 3.4 s at 4,000);
// - the sync tail's imported-slugs read and an atom batch's row lookup (#10605) find
//   receipts by `intent->>'passId'` and `intent->>'runKey'` (see persistence/schema.ts).
// Postgres builds each CONCURRENTLY outside a transaction, after dropping an INVALID
// leftover; PGLite builds them inline. While another session's build of one is still
// running, the migration fails instead of recording itself applied, so the next upgrade
// checks it again. schema.sql leaves them out: it replays on every boot, where a plain
// CREATE INDEX would block writes. DDL only: no column, no backfill.
export const MANAGED_ATOM_PAGE_CHECKPOINT_INDEX = { name: 'op_checkpoints_managed_atoms_page', table: 'op_checkpoints',
  sql: `CREATE INDEX IF NOT EXISTS op_checkpoints_managed_atoms_page
  ON op_checkpoints((completed_keys->0->>'pageId')) WHERE op='managed-atoms'` } as const;

export const MANAGED_READ_INDEXES = [MANAGED_ATOM_PAGE_CHECKPOINT_INDEX, PERSISTENCE_REQUEST_PASS_INDEX, PERSISTENCE_REQUEST_ATOM_RUN_INDEX] as const;

export const v345: Migration = {
  version: 345,
  name: 'managed_read_indexes',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 345, MANAGED_READ_INDEXES),
};
