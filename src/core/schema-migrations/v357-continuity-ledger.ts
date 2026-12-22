import type { Migration } from './types.ts';
import { CONTINUITY_SCHEMA_SQL } from '../continuity/schema.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// HARNESS-287038 Phase A: single transactional continuity ledger (tasks,
// append-only task_corrections, and Cut C action_intents with partial
// UNIQUE (owner_id, task_id, effect_slot)).
export const v357: Migration = {
  version: 357,
  name: 'continuity_ledger',
  idempotent: true,
  sql: CONTINUITY_SCHEMA_SQL,
};
