import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// ON DELETE CASCADE and SET NULL look up the referencing rows once per deleted job. These five referencing columns had
// no index that lookup can use (minion_inbox's two indexes on job_id are partial on other columns), so each job that
// `gbrain jobs prune` deleted scanned each table: on 500k jobs one day's prune took 25 s and a 30-day prune ran into
// the statement timeout, deleting nothing.
export const MINION_JOB_FOREIGN_KEY_INDEXES = [
  { name: 'idx_minion_inbox_job', table: 'minion_inbox',
    sql: 'CREATE INDEX IF NOT EXISTS idx_minion_inbox_job ON minion_inbox (job_id)' },
  { name: 'idx_mcp_spend_reservations_job', table: 'mcp_spend_reservations',
    sql: 'CREATE INDEX IF NOT EXISTS idx_mcp_spend_reservations_job ON mcp_spend_reservations (job_id) WHERE job_id IS NOT NULL' },
  { name: 'idx_minion_budget_log_job', table: 'minion_budget_log',
    sql: 'CREATE INDEX IF NOT EXISTS idx_minion_budget_log_job ON minion_budget_log (job_id) WHERE job_id IS NOT NULL' },
  { name: 'idx_minion_self_fix_log_child', table: 'minion_self_fix_log',
    sql: 'CREATE INDEX IF NOT EXISTS idx_minion_self_fix_log_child ON minion_self_fix_log (child_id) WHERE child_id IS NOT NULL' },
  { name: 'idx_subagent_rate_leases_owner_job', table: 'subagent_rate_leases',
    sql: 'CREATE INDEX IF NOT EXISTS idx_subagent_rate_leases_owner_job ON subagent_rate_leases (owner_job_id)' },
] as const;

export const v357: Migration = {
  version: 357,
  name: 'minion_job_foreign_key_indexes',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 357, MINION_JOB_FOREIGN_KEY_INDEXES),
};
