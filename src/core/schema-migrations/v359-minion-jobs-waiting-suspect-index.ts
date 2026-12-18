import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Every worker asks every few seconds whether a waiting job with the watchdog suspect mark is overdue
// (MinionQueue.hasOverdueWatchdogSuspect). Marked jobs are rare and the mark lives in `stacktrace`, so without this index
// the answer costs a read of every waiting job. The mark is frozen here; a change to it needs a new index.
export const MINION_JOBS_WAITING_SUSPECT_INDEX = {
  name: 'idx_minion_jobs_waiting_suspect',
  table: 'minion_jobs',
  sql: `CREATE INDEX IF NOT EXISTS idx_minion_jobs_waiting_suspect ON minion_jobs (queue, updated_at)
    WHERE status = 'waiting'
      AND (COALESCE(stacktrace, '[]'::jsonb) @> '["rss_watchdog_suspect: an RSS watchdog drain or a worker kill could not be attributed to this job alone; it runs alone from now on"]'::jsonb)`,
} as const;

export const v359: Migration = {
  version: 359,
  name: 'minion_jobs_waiting_suspect_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 359, [MINION_JOBS_WAITING_SUSPECT_INDEX]),
};
