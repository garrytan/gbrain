import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// The claim gate (assertNoUnreviewedJobs, src/core/minions/submission-authority.ts) asks for the live jobs whose
// authority is not the application one before every promotion, claim and stall sweep. Without an index on that
// predicate the answer, usually no rows, costs a read of every live job: on a 100k-job backlog 19 ms twice per job,
// 90% of a worker's time. The predicate is UNREVIEWED_LIVE_JOBS_WHERE, frozen here; a change there needs a new index.
export const MINION_JOBS_UNREVIEWED_LIVE_INDEX = {
  name: 'idx_minion_jobs_unreviewed_live',
  table: 'minion_jobs',
  sql: `CREATE INDEX IF NOT EXISTS idx_minion_jobs_unreviewed_live ON minion_jobs (id)
    WHERE status IN ('waiting','active','delayed','waiting-children','paused')
      AND submission_authority IS DISTINCT FROM '{"version":1,"kind":"application"}'::jsonb`,
} as const;

export const v356: Migration = {
  version: 356,
  name: 'minion_jobs_unreviewed_live_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 356, [MINION_JOBS_UNREVIEWED_LIVE_INDEX]),
};
