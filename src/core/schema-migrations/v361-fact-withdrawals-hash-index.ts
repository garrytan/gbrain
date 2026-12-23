import type { Migration } from './types.ts';
import { FACT_WITHDRAWALS_HASH_INDEX, WITHDRAWAL_DISCOVERY_INDEXES } from '../facts/withdrawal-schema.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// #13172: every fact read checks each fact against fact_withdrawals by (source_id, visibility, fact_hash) and accepts
// several subjects, which the primary key (source_id, visibility, subject, fact_hash) cannot serve. With thousands of
// withdrawn facts each check scanned them all, and the prompt hook's read missed its time limit. Postgres builds the
// indexes CONCURRENTLY outside a transaction, after dropping any INVALID leftover; PGLite builds them inline. schema.sql
// leaves them out because it replays on every boot, where a plain CREATE INDEX would block writes.
// While another session's CONCURRENTLY build is still running, the migration fails without recording itself applied,
// so the next upgrade rechecks it.
//
// #13271: withdrawing a fact without an entity searched every chunk and page body of the source for the claim. The two
// further indexes hold what decides whether a chunk or a page can carry one, so the search reads those alone.
export const v361: Migration = {
  version: 361,
  name: 'fact_withdrawals_hash_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 361, [FACT_WITHDRAWALS_HASH_INDEX, ...WITHDRAWAL_DISCOVERY_INDEXES]),
};
