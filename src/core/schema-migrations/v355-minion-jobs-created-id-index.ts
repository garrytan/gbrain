import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// `list_jobs` (job-list-page.ts) reads one page of jobs ordered on (created_at DESC, id DESC), and MinionQueue.getJobs
// one ordered on created_at DESC, which the same index serves by prefix. Finished jobs stay in minion_jobs until they
// are pruned, so without the index every page scans and top-N sorts the whole history: 250 ms per page at a million
// finished jobs. schema.sql leaves the index out because schema.sql replays on every boot, where a plain CREATE INDEX
// would block job writes; Postgres builds it CONCURRENTLY here, PGLite inline.
export const v355: Migration = {
  version: 355,
  name: 'minion_jobs_created_id_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 355, [{
    name: 'idx_minion_jobs_created_id',
    table: 'minion_jobs',
    sql: 'CREATE INDEX IF NOT EXISTS idx_minion_jobs_created_id ON minion_jobs (created_at DESC, id DESC)',
  }]),
};
