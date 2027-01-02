/** What the brain has stored about each source's syncs, for the owner's list of sources (src/core/source-state.ts). Only reads, and none of `pages`. */
import type { OlderItems } from '../connectors/saving.ts';
import { CONNECTOR_STATE_OP, connectorStateKey } from './connector-attempts.ts';
import type { SqlExecutor } from './executor.ts';
import { renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';

export interface SourceSyncRow {
  id: string; name: string; local_path: string | null; config: unknown; last_commit: string | null; last_sync_at: unknown; newest_content_at: unknown; incarnation: string;
}
/** A run that ended on an error, which the next good run takes away. */
export interface RecordedFailure { source_id: string; code: string; at: string }
export interface FinishedSyncJob { source_id: string; status: string; error_text: string | null; stopped_on: string | null; reason: string | null; causes: unknown; at: unknown }
/** How the last run of a collector ended. `stopped`: why it ended early. */
export interface CollectorLastRun { source_id: string; stopped: string | null; message: string | null; finished_at: string | null; older_items: OlderItems | null }
export interface SourceSyncRecords { sources: SourceSyncRow[]; failures: RecordedFailure[]; collectors: CollectorLastRun[]; jobs: FinishedSyncJob[] }

/** `COLLECTOR_STATE_OP` of connectors/saving-brain.ts, which would bring all of saving with it. */
const COLLECTOR_STATE = 'collector-state';

/** `minion_jobs` has no index on the name, so this looks at the newest jobs only. Autopilot syncs each source many times among so many. */
const NEWEST_JOBS = 20_000;

export async function readSourceSyncRecords(exec: Pick<SqlExecutor, 'executeRaw'>): Promise<SourceSyncRecords> {
  const read = <T>(statement: SqlFragment) => { const { text, params } = renderFragment(statement); return exec.executeRaw<T>(text, params); };
  const sources = await read<SourceSyncRow>(sqlFragment`
    SELECT id, name, local_path, config, last_commit, last_sync_at, newest_content_at, incarnation::text AS incarnation
      FROM sources WHERE archived IS NOT TRUE ORDER BY (id = 'default') DESC, id`);
  const byKey = new Map(sources.map(source => [connectorStateKey(source.id, source.incarnation), source.id]));
  const [ofConnectors, ofFolders, jobs] = await Promise.all([
    read<{ op: string; fingerprint: string; code: string; at: string | null; stopped: string | null; message: string | null; finished_at: string | null; older_items: OlderItems | null }>(sqlFragment`
    SELECT op, fingerprint, state->'last_failure'->>'code' AS code, state->'last_failure'->>'at' AS at, state->'last_run'->'stopped'->>'reason' AS stopped,
           state->'last_run'->'stopped'->>'message' AS message, state->'last_run'->>'finishedAt' AS finished_at, state->>'older_items' AS older_items
      FROM (SELECT op, fingerprint, completed_keys->0 AS state FROM op_checkpoints
             WHERE op = ANY(${[CONNECTOR_STATE_OP, COLLECTOR_STATE]}::text[]) AND fingerprint = ANY(${[...byKey.keys()]}::text[])) c`),
    read<{ source_id: string; code: string; at: unknown }>(sqlFragment`
    SELECT s.id AS source_id, c.completed_keys->0->>'code' AS code, c.updated_at AS at FROM op_checkpoints c
      JOIN sources s ON s.id = c.completed_keys->0->>'source_id' AND s.incarnation::text = c.completed_keys->0->>'source_incarnation'
     WHERE c.op = 'managed-sync-failure'`),
    read<FinishedSyncJob>(sqlFragment`
    SELECT DISTINCT ON (source_id) source_id, status, error_text, stopped_on, reason, causes, at FROM (
      SELECT id, COALESCE(data->>'sourceId', data->>'source_id') AS source_id, status, error_text, result->>'stopped_on' AS stopped_on, result->>'reason' AS reason,
             result->'partial_causes' AS causes, COALESCE(finished_at, updated_at) AS at
        FROM minion_jobs
       WHERE name = 'sync' AND id > (SELECT max(id) FROM minion_jobs) - ${NEWEST_JOBS}::int AND status IN ('completed', 'failed', 'dead')
         AND result->>'skipped' IS DISTINCT FROM 'true') j
     WHERE source_id IS NOT NULL ORDER BY source_id, id DESC`),
  ]);
  return {
    sources, jobs,
    collectors: ofConnectors.filter(({ op }) => op === COLLECTOR_STATE).map(({ fingerprint, stopped, message, finished_at, older_items }) => ({ source_id: byKey.get(fingerprint)!, stopped, message, older_items,
      finished_at: finished_at === null ? null : new Date(Number(finished_at)).toISOString() })),
    failures: [
      ...ofConnectors.flatMap(({ op, fingerprint, code, at }) => op === CONNECTOR_STATE_OP && at !== null ? [{ source_id: byKey.get(fingerprint)!, code, at }] : []),
      ...ofFolders.map(({ at, ...failure }) => ({ ...failure, at: new Date(at as string | Date).toISOString() })),
    ],
  };
}
