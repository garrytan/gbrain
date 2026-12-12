/**
 * Part 8 8.4: the master statement each carried read keeps. The texts were copied out of the callers at origin/master
 * b1ec662196 (core/sync-attempt.ts JOB_SQL with its SUBSTANTIVE, LIMITED and LANDED fragments rendered in, and
 * core/source-health.ts pageCountsBySource and chunkCountsBySource, where each ran through `engine.executeRaw`),
 * never produced from the helpers. Whitespace is normalized, as the statement text is.
 *
 * Not pinned: readSourceJobCounts binds its 24 hours as a float8 second count where master wrote an INTERVAL, and it,
 * readEmbedBackfillBySource and countJobsByStatus add an ORDER BY master lacked (RUST_ENGINE_INTERFACES.md "Text order").
 */
import { expect, test } from 'bun:test';
import * as health from '../src/core/engine-sql/health.ts';
import * as jobsChecks from '../src/core/engine-sql/jobs-checks.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { unscopedExecutor } from '../src/core/engine-sql/brands.ts';

type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[][] = []): { exec: SqlExecutor; calls: Call[] } {
  const calls: Call[] = [];
  const exec = { executeRaw: async (text: string, params: unknown[] = []) => { calls.push({ text: text.replace(/\s+/g, ' ').trim(), params }); return rows.shift() ?? []; } } as unknown as SqlExecutor;
  return { exec, calls };
}
const unscoped = (exec: SqlExecutor) => unscopedExecutor(exec, 'part8-84 master sql pin');
const norm = (sql: string) => sql.replace(/\s+/g, ' ').trim();

test('readLastSyncJob keeps master JOB_SQL and its bind vector', async () => {
  const master = `WITH jobs AS (SELECT id, status, result, created_at, started_at, lock_until, COALESCE(finished_at, started_at, created_at) AS at
    FROM minion_jobs WHERE name='sync'
      AND (COALESCE(data->>'sourceId', data->>'source_id')=$1 OR (COALESCE(data->>'sourceId', data->>'source_id') IS NULL
        AND (data->>'repoPath' IS NULL AND $1='default' OR data->>'repoPath'=(SELECT local_path FROM sources WHERE id=$1))))),
  chain AS (SELECT max(created_at) FILTER (WHERE COALESCE(status = 'completed' AND result->>'status' = 'partial' AND result->>'stopped_on' = 'usage_limit'
  AND COALESCE(result->>'reason', '') NOT IN ('writer_pending', 'timeout'), false) AND COALESCE((result->>'added')::numeric, 0) + COALESCE((result->>'modified')::numeric, 0) + COALESCE((result->>'deleted')::numeric, 0) > 0) AS landed_created, max(at) FILTER (WHERE COALESCE(status = 'completed' AND result->>'status' = 'partial' AND result->>'stopped_on' = 'usage_limit'
  AND COALESCE(result->>'reason', '') NOT IN ('writer_pending', 'timeout'), false) AND COALESCE((result->>'added')::numeric, 0) + COALESCE((result->>'modified')::numeric, 0) + COALESCE((result->>'deleted')::numeric, 0) > 0) AS landed_at,
      max(created_at) FILTER (WHERE NOT COALESCE(status IN ('waiting', 'delayed', 'waiting-children', 'paused') OR (status = 'active' AND lock_until > now())
  OR (status = 'completed' AND (result->>'skipped' = 'true' OR (result->>'stopped_on' = 'usage_limit' AND result->>'reason' IN ('writer_pending', 'timeout')))), false) AND NOT (COALESCE(status = 'completed' AND result->>'status' = 'partial' AND result->>'stopped_on' = 'usage_limit'
  AND COALESCE(result->>'reason', '') NOT IN ('writer_pending', 'timeout'), false))) AS broken_created
    FROM jobs WHERE $2::timestamptz IS NOT NULL AND at >= $2::timestamptz)
SELECT j.id AS job_id, j.status, j.result->>'status' AS result_status, j.result->>'failedFiles' AS failed_files, j.result->'partial_causes' AS partial_causes,
    (j.status='active' AND j.lock_until > now()) AS live, j.started_at, j.at,
    CASE WHEN c.broken_created IS NULL OR c.broken_created < c.landed_created THEN c.landed_at END AS usage_limited_since
  FROM (SELECT * FROM jobs ORDER BY created_at DESC, id DESC LIMIT 1) j CROSS JOIN chain c`;
  const { exec, calls } = recorder([[]]);
  expect(await jobsChecks.readLastSyncJob(exec, 'src', '2026-01-01T00:00:00.000Z')).toBeNull();
  expect(calls).toEqual([{ text: norm(master), params: ['src', '2026-01-01T00:00:00.000Z'] }]);
});

test('countLivePagesBySource keeps its master statement', async () => {
  const { exec, calls } = recorder([[{ source_id: 'a', n: 2 }]]);
  expect(await health.countLivePagesBySource(unscoped(exec))).toEqual([{ source_id: 'a', n: 2 }]);
  expect(calls).toEqual([{ text: norm(`SELECT source_id, COUNT(*)::int AS n FROM pages WHERE deleted_at IS NULL GROUP BY source_id`), params: [] }]);
});

test('countChunksBySource keeps its master statement for the active embedding column', async () => {
  const { exec, calls } = recorder([[]]);
  await health.countChunksBySource(unscoped(exec), 'embedding');
  expect(calls).toEqual([{ text: norm(`SELECT p.source_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE c."embedding" IS NOT NULL)::int AS embedded
    FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.deleted_at IS NULL GROUP BY p.source_id`), params: [] }]);
});
