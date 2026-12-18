import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// A submission that coalesces by payload looks for a waiting job with the same `data.__param_hash` (admitJob,
// src/core/engine-sql/jobs.ts). Without this index a payload nobody has queued costs a read of every waiting job.
export const MINION_JOBS_WAITING_PARAM_HASH_INDEX = {
  name: 'idx_minion_jobs_waiting_param_hash',
  table: 'minion_jobs',
  sql: `CREATE INDEX IF NOT EXISTS idx_minion_jobs_waiting_param_hash ON minion_jobs ((data->>'__param_hash')) WHERE status = 'waiting'`,
} as const;

export const v360: Migration = {
  version: 360,
  name: 'minion_jobs_waiting_param_hash_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 360, [MINION_JOBS_WAITING_PARAM_HASH_INDEX]),
};
