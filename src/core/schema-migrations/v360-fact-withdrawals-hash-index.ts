import type { Migration } from './types.ts';
import { FACT_WITHDRAWALS_HASH_INDEX } from '../facts/withdrawal-schema.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// #13172: every fact read checks each fact against fact_withdrawals by (source_id, visibility, fact_hash) and accepts
// several subjects, which the primary key (source_id, visibility, subject, fact_hash) cannot serve. With thousands of
// withdrawn facts each check scanned them all, and the prompt hook's read missed its time limit. Postgres builds the
// index CONCURRENTLY outside a transaction, after dropping any INVALID leftover; PGLite builds it inline. schema.sql
// leaves it out because it replays on every boot, where a plain CREATE INDEX would block forgetting and purging facts.
// While another session's CONCURRENTLY build is still running, the migration fails without recording itself applied,
// so the next upgrade rechecks it.
export const v360: Migration = {
  version: 360,
  name: 'fact_withdrawals_hash_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 360, [FACT_WITHDRAWALS_HASH_INDEX]),
};
