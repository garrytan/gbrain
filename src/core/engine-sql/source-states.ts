/** What the brain has stored about each source's syncs, for the owner's list of sources (src/core/source-state.ts). Only reads, and none of `pages`. */
import { CONNECTOR_STATE_OP, connectorStateKey } from './connector-attempts.ts';
import type { SqlExecutor } from './executor.ts';
import { renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';

export interface SourceSyncRow {
  id: string; name: string; local_path: string | null; config: unknown; last_commit: string | null; last_sync_at: unknown; newest_content_at: unknown; incarnation: string;
}
/** A run that ended on an error, which the next good run takes away. */
export interface RecordedFailure { source_id: string; code: string; at: string }
export interface FinishedSyncJob { source_id: string; status: string; error_text: string | null; stopped_on: string | null; causes: unknown; at: unknown }
export interface SourceSyncRecords { sources: SourceSyncRow[]; failures: RecordedFailure[]; jobs: FinishedSyncJob[] }

/** `minion_jobs` has no index on the name, so this looks at the newest jobs only. Autopilot syncs each source many times among so many. */
const NEWEST_JOBS = 20_000;

export async function readSourceSyncRecords(exec: Pick<SqlExecutor, 'executeRaw'>): Promise<SourceSyncRecords> {
  const read = <T>(statement: SqlFragment) => { const { text, params } = renderFragment(statement); return exec.executeRaw<T>(text, params); };
  const sources = await read<SourceSyncRow>(sqlFragment`
    SELECT id, name, local_path, config, last_commit, last_sync_at, newest_content_at, incarnation::text AS incarnation
      FROM sources WHERE archived IS NOT TRUE ORDER BY (id = 'default') DESC, id`);
  const byKey = new Map(sources.map(source => [connectorStateKey(source.id, source.incarnation), source.id]));
  const [ofConnectors, ofFolders, jobs] = await Promise.all([
    read<{ fingerprint: string; code: string; at: string }>(sqlFragment`
    SELECT fingerprint, completed_keys->0->'last_failure'->>'code' AS code, completed_keys->0->'last_failure'->>'at' AS at FROM op_checkpoints
     WHERE op = ${CONNECTOR_STATE_OP} AND fingerprint = ANY(${[...byKey.keys()]}::text[]) AND completed_keys->0->'last_failure'->>'at' IS NOT NULL`),
    read<{ source_id: string; code: string; at: unknown }>(sqlFragment`
    SELECT s.id AS source_id, c.completed_keys->0->>'code' AS code, c.updated_at AS at FROM op_checkpoints c
      JOIN sources s ON s.id = c.completed_keys->0->>'source_id' AND s.incarnation::text = c.completed_keys->0->>'source_incarnation'
     WHERE c.op = 'managed-sync-failure'`),
    read<FinishedSyncJob>(sqlFragment`
    SELECT DISTINCT ON (source_id) source_id, status, error_text, stopped_on, causes, at FROM (
      SELECT id, COALESCE(data->>'sourceId', data->>'source_id') AS source_id, status, error_text, result->>'stopped_on' AS stopped_on,
             result->'partial_causes' AS causes, COALESCE(finished_at, updated_at) AS at
        FROM minion_jobs
       WHERE name = 'sync' AND id > (SELECT max(id) FROM minion_jobs) - ${NEWEST_JOBS}::int AND status IN ('completed', 'failed', 'dead')
         AND result->>'skipped' IS DISTINCT FROM 'true') j
     WHERE source_id IS NOT NULL ORDER BY source_id, id DESC`),
  ]);
  return {
    sources, jobs,
    failures: [
      ...ofConnectors.map(({ fingerprint, ...failure }) => ({ source_id: byKey.get(fingerprint)!, ...failure })),
      ...ofFolders.map(({ at, ...failure }) => ({ ...failure, at: new Date(at as string | Date).toISOString() })),
    ],
  };
}
