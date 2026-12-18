import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Request receipts are permanent, so every read of `gbrain sources writer status` (persistence/diagnostics.ts) that
// no index covers walks the whole journal: 850 ms per call at a million finished requests. Three partial indexes,
// each holding only the rows its read can return:
// - `blocked_reason IS NOT NULL` is the one arm of the blocker list's OR without an index; with it the planner
//   combines the three arms instead of scanning the table.
// - `error_detail IS NOT NULL` serves the newest-failures read, which otherwise walks the sequence index backwards
//   through every successful receipt looking for 20 failures.
// - The newest committed sync receipt of a worktree. persistence_requests_foreground_committed answers the same
//   question for the other receipts; compaction drops the intent and with it a receipt's entry here.
// schema.sql leaves them out because schema.sql replays on every boot, where a plain CREATE INDEX would block writes;
// Postgres builds them CONCURRENTLY here, PGLite inline.
export const v355: Migration = {
  version: 355,
  name: 'persistence_writer_status_indexes',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 355, [{
    name: 'persistence_requests_blocked',
    table: 'persistence_requests',
    sql: 'CREATE INDEX IF NOT EXISTS persistence_requests_blocked ON persistence_requests(sequence) WHERE blocked_reason IS NOT NULL',
  }, {
    name: 'persistence_requests_error_detail',
    table: 'persistence_requests',
    sql: 'CREATE INDEX IF NOT EXISTS persistence_requests_error_detail ON persistence_requests(sequence) WHERE error_detail IS NOT NULL',
  }, {
    name: 'persistence_requests_sync_committed_sequence',
    table: 'persistence_requests',
    sql: `CREATE INDEX IF NOT EXISTS persistence_requests_sync_committed_sequence ON persistence_requests(worktree_id,sequence)
      WHERE state='committed' AND COALESCE(intent->>'kind','') LIKE 'managed_sync_%'`,
  }]),
};
