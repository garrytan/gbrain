import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// `gbrain jobs list` and list_jobs read newest first by (created_at, id); list_jobs `finished_since` reads oldest first by
// (finished_at, id). With no index in either order, each page scanned and sorted the whole job history.
export const MINION_JOB_LISTING_INDEXES = [
  { name: 'idx_minion_jobs_created', table: 'minion_jobs',
    sql: 'CREATE INDEX IF NOT EXISTS idx_minion_jobs_created ON minion_jobs (created_at, id)' },
  { name: 'idx_minion_jobs_finished', table: 'minion_jobs',
    sql: 'CREATE INDEX IF NOT EXISTS idx_minion_jobs_finished ON minion_jobs (finished_at, id) WHERE finished_at IS NOT NULL' },
] as const;

export const v358: Migration = {
  version: 358,
  name: 'minion_job_listing_indexes',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 358, MINION_JOB_LISTING_INDEXES),
};
