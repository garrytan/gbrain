import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// `maxWaiting` and `maxPending` count the waiting jobs of one name, queue and source before every capped submission
// (admitJob, src/core/engine-sql/jobs.ts). Without this index the count reads every waiting job, whoever's it is.
export const MINION_JOBS_WAITING_SCOPE_INDEX = {
  name: 'idx_minion_jobs_waiting_scope',
  table: 'minion_jobs',
  sql: `CREATE INDEX IF NOT EXISTS idx_minion_jobs_waiting_scope
    ON minion_jobs (name, queue, (COALESCE(data->>'sourceId', data->>'source_id'))) WHERE status = 'waiting'`,
} as const;

export const v361: Migration = {
  version: 361,
  name: 'minion_jobs_waiting_scope_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 361, [MINION_JOBS_WAITING_SCOPE_INDEX]),
};
