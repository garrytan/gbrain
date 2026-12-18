import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Each deleted minion_jobs row runs one referential check per foreign key that
// points at it, and these five referencing columns had no index the check can
// use (minion_inbox's two job_id indexes are partial on other columns), so every
// check scanned the child table. `gbrain jobs prune` then cost (jobs deleted) x
// (child rows) and, past the statement_timeout, deleted nothing. Nullable columns
// get a partial index: the check's `col = $1` is strict. minion_inbox and
// subagent_rate_leases are schema.sql tables, so fresh installs get theirs there;
// the other three tables exist only through migrations. Postgres builds what is
// still missing CONCURRENTLY outside a transaction, PGLite inline. DDL only.
const INDEXES = [
  { name: 'idx_minion_inbox_job', table: 'minion_inbox',
    sql: 'CREATE INDEX IF NOT EXISTS idx_minion_inbox_job ON minion_inbox (job_id)' },
  { name: 'idx_rate_leases_owner_job', table: 'subagent_rate_leases',
    sql: 'CREATE INDEX IF NOT EXISTS idx_rate_leases_owner_job ON subagent_rate_leases (owner_job_id)' },
  { name: 'idx_mcp_spend_reservations_job', table: 'mcp_spend_reservations',
    sql: 'CREATE INDEX IF NOT EXISTS idx_mcp_spend_reservations_job ON mcp_spend_reservations (job_id) WHERE job_id IS NOT NULL' },
  { name: 'minion_budget_log_job_idx', table: 'minion_budget_log',
    sql: 'CREATE INDEX IF NOT EXISTS minion_budget_log_job_idx ON minion_budget_log (job_id) WHERE job_id IS NOT NULL' },
  { name: 'minion_self_fix_log_child_idx', table: 'minion_self_fix_log',
    sql: 'CREATE INDEX IF NOT EXISTS minion_self_fix_log_child_idx ON minion_self_fix_log (child_id) WHERE child_id IS NOT NULL' },
] as const;

export const v355: Migration = {
  version: 355,
  name: 'minion_jobs_foreign_key_indexes',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 355, INDEXES),
};
