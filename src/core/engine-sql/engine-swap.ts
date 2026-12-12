/**
 * The engine swap's reads on the old primary (PGLite or Postgres): table lists and row counts for the recovery checkpoint,
 * the write-pause estimate, the gates, the claimed-source read, the Postgres checkpoint probes and the seed-gap count.
 * Every function takes the executor it runs on and binds its values; a caller keeps its own error handling (a table an
 * older schema lacks, a capability refusal). None runs against the Rust store.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;
type Query = (sql: string) => Promise<Array<Record<string, unknown>>>;

const TABLES_SQL = `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = current_schema() AND c.relkind = 'r' ORDER BY c.relname COLLATE "C"`;

/** The ordinary tables of the current schema, in byte order. */
export async function listSwapTables(engine: Raw): Promise<string[]> {
  return (await engine.executeRaw<{ name: string }>(TABLES_SQL)).map(r => r.name);
}

async function countTables(query: Query): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const { name } of await query(TABLES_SQL) as Array<{ name: string }>) {
    const [row] = await query(`SELECT count(*)::int AS n FROM "${name.replace(/"/g, '""')}"`);
    out[name] = Number(row?.n ?? 0);
  }
  return out;
}

/** The row count of every table, read on a connected engine. */
export function swapTableCounts(engine: Raw): Promise<Record<string, number>> {
  return countTables(sql => engine.executeRaw(sql));
}

/** The row count of every table, read on a bare PGLite database (the checkpoint verification's scratch copy). */
export function swapTableCountsOnPglite(db: { query<T>(sql: string): Promise<{ rows: T[] }> }): Promise<Record<string, number>> {
  return countTables(async sql => (await db.query<Record<string, unknown>>(sql)).rows);
}

/** The planner's row estimate over the current schema's tables (no table scan). */
export async function readEstimatedRows(engine: Raw): Promise<number | string | null | undefined> {
  const [row] = await engine.executeRaw<{ n: number | string }>(`SELECT COALESCE(sum(GREATEST(c.reltuples, 0)), 0)::bigint AS n FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relkind = 'r'`);
  return row?.n;
}

/** Persistence requests that have not finished. */
export async function readPendingRequestCount(engine: Raw): Promise<number | string | null | undefined> {
  const [row] = await engine.executeRaw<{ n: number | string }>(`SELECT count(*)::int AS n FROM persistence_requests WHERE state IN ('queued', 'deferred', 'running', 'recovering')`);
  return row?.n;
}

/** Folder rule rows. */
export async function readAccessRuleCount(engine: Raw): Promise<number | undefined> {
  const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM access_rules');
  return row?.n;
}

/** Access tokens that are not revoked. */
export async function readActiveAccessTokenCount(engine: Raw): Promise<number | undefined> {
  const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM access_tokens WHERE revoked_at IS NULL');
  return row?.n;
}

/** OAuth client rows. */
export async function readOauthClientCount(engine: Raw): Promise<number | undefined> {
  const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM oauth_clients');
  return row?.n;
}

/** The local paths of the brain's sources, in byte order of their ids. */
export async function readSourceLocalPaths(engine: Raw): Promise<Array<string | null>> {
  const rows = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE local_path IS NOT NULL ORDER BY id COLLATE "C"');
  return rows.map(r => r.local_path);
}

/** The sources a writer binding claims at their current incarnation, in id order. */
export async function readClaimedSourceIds(engine: Raw): Promise<string[]> {
  const rows = await engine.executeRaw<{ id: string }>(`SELECT s.id FROM sources s
  WHERE EXISTS(SELECT 1 FROM persistence_source_bindings b WHERE b.source_id=s.id AND b.source_incarnation=s.incarnation)
  ORDER BY s.id COLLATE "C"`);
  return rows.map(r => String(r.id));
}

/** `server_version_num` of the Postgres primary. */
export async function readServerVersionNum(engine: Raw): Promise<number | string | undefined> {
  const [row] = await engine.executeRaw<{ n: number | string }>(`SELECT current_setting('server_version_num')::int AS n`);
  return row?.n;
}

/** The size of the Postgres primary's database, in bytes. */
export async function readDatabaseSize(engine: Raw): Promise<number | string | undefined> {
  const [row] = await engine.executeRaw<{ n: number | string }>('SELECT pg_database_size(current_database())::bigint AS n');
  return row?.n;
}

/** Other gbrain sessions on this database by application_name, leaving out `ownApplicationName` (bound, never spliced). */
export async function readOtherGbrainSessionCount(engine: Raw, ownApplicationName: string): Promise<number | string | undefined> {
  const [row] = await engine.executeRaw<{ n: number | string }>(
    `SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
        AND application_name LIKE 'gbrain %' AND application_name <> $1`, [ownApplicationName]);
  return row?.n;
}

/** The `shared_skill_state` row count, as text. */
export async function readSharedSkillStateCount(engine: Raw): Promise<string | undefined> {
  const [row] = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM shared_skill_state');
  return row?.n;
}

/** Runs one of the seed plan's count statements (built by src/shadow/seed-gaps.ts, values bound by it) on the primary. */
export function runSeedGapCount(engine: Raw, sql: string, params?: unknown[]): Promise<Array<Record<string, unknown>>> {
  return engine.executeRaw<Record<string, unknown>>(sql, params);
}
