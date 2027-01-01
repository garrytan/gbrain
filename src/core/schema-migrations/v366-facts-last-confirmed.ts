import type { Migration } from './types.ts';
import { addColumnsInShortWaits, runMigrationStatement } from './helpers.ts';
import { MANAGED_WRITER_GUARD_FUNCTION_SQL } from '../persistence/writer-guard-schema.ts';

// When the user last said a fact that was already saved. Saving a repeat answers `duplicate` and changes nothing else, so
// a preference said again aged as if it had been said once. NULL until then; created_at keeps the original date.
// A nullable column without a default reads and rewrites no row. The guard's function lets exactly this column change
// outside a coordinated write (confirm-facts.ts); replacing a function locks no table.
export const v366: Migration = {
  version: 366,
  name: 'facts_last_confirmed',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: async engine => {
    await addColumnsInShortWaits(engine, 366, 'facts', { last_confirmed_at: 'TIMESTAMPTZ' });
    await runMigrationStatement(engine, 366, MANAGED_WRITER_GUARD_FUNCTION_SQL);
  },
};
