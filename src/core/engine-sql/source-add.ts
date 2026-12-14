/**
 * The source-row statements of `sources add` on a brain without managed storage (sources-ops.ts addSource, Path B and
 * the #3903 attach) and the MCP client-usage read its default-search choice makes (mcp-usage.ts readClientOpUsage):
 * SQL once for both engines. The statements are the ones the callers sent through `executeRaw` before they became
 * members, byte for byte (test/source-add-sql-pin.test.ts). They run on the engine they are called on.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** A source's id and local path (null for a path-less source). */
export interface SourceIdPath { id: string; local_path: string | null }

/** The row `sources add` prints after it registers a source. */
export interface AddedSourceRow {
  id: string; name: string; local_path: string | null; last_commit: string | null; last_sync_at: Date | null;
  config: unknown; created_at: Date;
}

/** A path source `sources add` inserts; `config` is stored as given. */
export interface PathSourceInsert { id: string; name: string; local_path: string | null; config: Record<string, unknown> }

/** One (client, operation) count of successful MCP requests in the window; `last_seen` is a Date or ISO text. */
export interface ClientOpUsageRow { token_name: string | null; operation: string; n: number | string; last_seen: unknown }

export const SOURCE_ID_PATH_SQL = `SELECT id, local_path FROM sources WHERE id = $1`;
export const OTHER_SOURCE_PATHS_SQL = `SELECT id, local_path FROM sources WHERE local_path IS NOT NULL AND id != $1`;
export const INSERT_PATH_SOURCE_SQL = `INSERT INTO sources (id, name, local_path, config)
             VALUES ($1, $2, $3, $4::text::jsonb)`;
export const ATTACH_SOURCE_PATH_SQL = `UPDATE sources
            SET local_path = $2,
                name = COALESCE($3, name),
                config = CASE WHEN $4::boolean IS NULL THEN config
                              ELSE COALESCE(config, '{}'::jsonb)
                                   || jsonb_build_object('federated', $4::boolean) END
          WHERE id = $1`;
export const ADDED_SOURCE_ROW_SQL = `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at
       FROM sources WHERE id = $1`;
export const CLIENT_OP_USAGE_SQL = `SELECT token_name, operation, count(*)::int AS n, max(created_at) AS last_seen
       FROM mcp_request_log
      WHERE created_at > now() - ($1::int * interval '1 day')
        AND token_name IS NOT NULL
        AND status IN ('success', 'success_with_warnings', 'accepted_pending')
      GROUP BY token_name, operation`;

/** The source's id and path, archived or not; null when there is no such source. */
export async function readSourceIdAndPath(exec: Raw, sourceId: string): Promise<SourceIdPath | null> {
  const [row] = await exec.executeRaw<SourceIdPath>(SOURCE_ID_PATH_SQL, [sourceId]);
  return row ?? null;
}

/** Every other source (archived ones too) that has a local path, in no set order. */
export function listOtherSourcePaths(exec: Raw, sourceId: string): Promise<Array<{ id: string; local_path: string }>> {
  return exec.executeRaw<{ id: string; local_path: string }>(OTHER_SOURCE_PATHS_SQL, [sourceId]);
}

/** Inserts the source with a new incarnation; a taken id fails as the unique key does. */
export async function insertPathSource(exec: Raw, row: PathSourceInsert): Promise<void> {
  await exec.executeRaw(INSERT_PATH_SOURCE_SQL, [row.id, row.name, row.local_path, JSON.stringify(row.config)]);
}

/**
 * #3903: sets a path-less source's path, its name when given, and `config.federated` when given; other fields stay. No
 * source, no change. write-misc.ts `attachSourcePath` is the same UPDATE with other whitespace, run on Postgres's
 * autocommit connection; this one keeps addSource's text and runs on the engine it is called on, as addSource did.
 */
export async function attachSourceLocalPath(exec: Raw, sourceId: string, localPath: string, name: string | null, federated: boolean | null): Promise<void> {
  await exec.executeRaw(ATTACH_SOURCE_PATH_SQL, [sourceId, localPath, name, federated]);
}

/** The added source's row, or null when it is gone. */
export async function readAddedSourceRow(exec: Raw, sourceId: string): Promise<AddedSourceRow | null> {
  const [row] = await exec.executeRaw<AddedSourceRow>(ADDED_SOURCE_ROW_SQL, [sourceId]);
  return row ?? null;
}

/** Successful MCP requests per (client, operation) over the trailing `days`; requests with no client name are left out. */
export function readClientOpUsageRows(exec: Raw, days: number): Promise<ClientOpUsageRow[]> {
  return exec.executeRaw<ClientOpUsageRow>(CLIENT_OP_USAGE_SQL, [days]);
}
