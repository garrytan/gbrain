/** Writer-version stamps on persistence_requests (migration 178): observation of older writers, not prevention. */
import { VERSION } from '../../version.ts';
import { existingHostIdFor, hostIdFor } from './identity.ts';
import type { SqlEngine } from './model.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import type { BrainEngine } from '../engine.ts';
import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';

/** Writers older than this may still delete database-only timeline rows during publication. */
export const WRITER_VERSION_FLOOR = '0.60.5.0';
export const UNSTAMPED_WRITER = 'unstamped (binary older than this release)';

/** Numeric comparison on all four components; null when either side is not a version. */
export function compareWriterVersions(a: string, b: string): number | null {
  const parse = (value: string) => {
    const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/.exec(value.trim());
    return match ? match.slice(1, 5).map(part => Number(part ?? 0)) : null;
  };
  const left = parse(a), right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < 4; i++) if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  return 0;
}
export function writerVersionLabel(version: string | null): string { return version ?? UNSTAMPED_WRITER; }
/** True for a missing stamp or a recorded version below `floor` (an unparsable version counts as below). */
export function writerVersionBelowFloor(version: string | null, floor = WRITER_VERSION_FLOOR): boolean {
  if (version === null) return true;
  const order = compareWriterVersions(version, floor);
  return order === null || order < 0;
}

/**
 * This binary's stamp. An unavailable host identity stamps no host rather than failing the write; `mint: false` (the
 * ingest log, written by commands that never register a writer) reads an existing identity and never creates one.
 * Every write path that stamps it also sets the segment-reader mark (migration v254), which only binaries that read
 * segmented pages write: a version string cannot tell a build with segment readers from a release of the same
 * version without them.
 */
export function writerStamp(opts: { mint?: boolean; engine?: object } = {}): { version: string; hostId: string | null } {
  let hostId: string | null = null;
  // `engine`: the host id that engine was opened with (engine-open.ts), else this process's file identity.
  try { hostId = opts.mint === false ? existingHostIdFor(opts.engine) : hostIdFor(opts.engine); } catch { /* unwritable or invalid identity: stamp the version only */ }
  return { version: VERSION, hostId };
}

export interface ObservedWriterVersion {
  role: 'admitter' | 'consumer'; host_id: string | null; principal: string; version: string | null; version_label: string; last_seen: string | null;
}
const labelled = <R extends { version: string | null }>(row: R) => ({ ...row, version_label: writerVersionLabel(row.version) });
const iso = (value: unknown) => value === null || value === undefined ? null : new Date(value as string).toISOString();

type WriterVersionRow = Pick<ObservedWriterVersion, 'role' | 'host_id' | 'principal' | 'version'> & { last_seen: string };
/** The answer the consumer's upkeep saved: the newest row of every group, complete for requests admitted or published before `through`. */
interface SavedWriterVersions { through: string; rows: WriterVersionRow[] }
const WRITER_VERSIONS_OP = 'writer-versions', WRITER_VERSIONS_KEY = 'all', SAVE_EVERY_MS = 60 * 60_000, SAVE_FROM_REQUESTS = 5_000;
const savedAt = new WeakMap<object, number>();

/**
 * Latest admitter and consumer version per host and principal across all retained requests, newest first. Requests are
 * kept for good, so this reads the answer `saveWriterVersions` keeps and adds only what was admitted or published since.
 * Without a saved answer (no consumer has run its upkeep yet) it reads every request. It never writes.
 */
export async function listWriterVersions(engine: SqlEngine, limit = 50): Promise<ObservedWriterVersion[]> {
  requireLegacyPart5Sql(engine, 'listWriterVersions');
  return (await newestWriterVersions(engine, await savedWriterVersions(engine))).slice(0, limit).map(row => ({ role: row.role, host_id: row.host_id, principal: row.principal, version: row.version,
    version_label: writerVersionLabel(row.version), last_seen: iso(row.last_seen) }));
}

async function savedWriterVersions(engine: SqlEngine): Promise<SavedWriterVersions | null> {
  const [saved] = await engine.executeRaw<{ value: SavedWriterVersions | string | null }>('SELECT completed_keys->0 AS value FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [WRITER_VERSIONS_OP, WRITER_VERSIONS_KEY]);
  return typeof saved?.value === 'string' ? JSON.parse(saved.value) as SavedWriterVersions : saved?.value ?? null;
}

async function newestWriterVersions(engine: SqlEngine, before: SavedWriterVersions | null): Promise<WriterVersionRow[]> {
  const since = (column: string) => before ? ` AND ${column}>=$1::text::timestamptz` : '';
  const read = await engine.executeRaw<WriterVersionRow>(
    `SELECT role,host_id,principal,version,to_char(last_seen AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_seen FROM (SELECT * FROM (
      SELECT DISTINCT ON (admitter_host_id,principal_kind,principal_id) 'admitter' AS role,admitter_host_id::text AS host_id,
        principal_kind||':'||principal_id AS principal,admitter_version AS version,created_at AS last_seen
      FROM persistence_requests WHERE true${since('created_at')} ORDER BY admitter_host_id,principal_kind,principal_id,created_at DESC) a
    UNION ALL SELECT * FROM (
      SELECT DISTINCT ON (consumer_host_id,principal_kind,principal_id) 'consumer' AS role,consumer_host_id::text AS host_id,
        principal_kind||':'||principal_id AS principal,consumer_version AS version,COALESCE(published_at,completed_at) AS last_seen
      FROM persistence_requests WHERE state='committed' AND COALESCE(published_at,completed_at) IS NOT NULL${since('COALESCE(published_at,completed_at)')}
      ORDER BY consumer_host_id,principal_kind,principal_id,COALESCE(published_at,completed_at) DESC) c) v`, before ? [before.through] : []);
  const newest = new Map<string, WriterVersionRow>();
  for (const row of [...read, ...before?.rows ?? []]) {
    const key = JSON.stringify([row.role, row.host_id, row.principal]), held = newest.get(key);
    if (!held || row.last_seen > held.last_seen) newest.set(key, row);
  }
  return [...newest.values()].sort((a, b) => a.last_seen < b.last_seen ? 1 : a.last_seen > b.last_seen ? -1 : 0);
}

/**
 * The consumer's upkeep, tried at most once an hour per process: saves the answer (op_checkpoints) that the next reads
 * start from, unless any process did within the hour or the brain keeps so few requests that reading them all is quick.
 * `through` stays an hour behind, past any transaction still open. Losing the row costs one full read.
 */
export async function saveWriterVersions(engine: SqlEngine, now = Date.now()): Promise<void> {
  if (now - (savedAt.get(engine) ?? -Infinity) < SAVE_EVERY_MS) return;
  savedAt.set(engine, now);
  const [kept] = await engine.executeRaw<{ requests: number }>('SELECT COALESCE(max(sequence)-min(sequence),0)::float8 AS requests FROM persistence_requests');
  if (Number(kept?.requests ?? 0) < SAVE_FROM_REQUESTS) return;
  const saved = await savedWriterVersions(engine);
  if (saved && now - Date.parse(saved.through) < 2 * SAVE_EVERY_MS) return;
  const rows = await newestWriterVersions(engine, saved);
  await engine.executeRaw(`INSERT INTO op_checkpoints (op,fingerprint,completed_keys,updated_at)
      SELECT $1,$2,jsonb_build_array(jsonb_build_object('through',to_char((now()-interval '1 hour') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'rows',$3::text::jsonb)),now()
      ON CONFLICT (op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`,
  [WRITER_VERSIONS_OP, WRITER_VERSIONS_KEY, JSON.stringify(rows)]);
}

export interface RecentWriterVersion extends ObservedWriterVersion { requests: number; }

/**
 * Committed requests published in the last `days`, grouped per role, host and principal. Admitters count
 * only when admitted after the migration cutoff and consumers only when published after it, so a request
 * admitted before the cutoff and published after it is judged by its publication. An unstamped consumer's
 * host falls back to the worktree owner, the only host that can publish a filesystem request.
 */
export async function recentWriterVersions(engine: SqlEngine, days = 7): Promise<RecentWriterVersion[]> {
  requireLegacyPart5Sql(engine, 'recentWriterVersions');
  const rows = await engine.executeRaw<{ role: 'admitter' | 'consumer'; host_id: string | null; principal: string; version: string | null; last_seen: unknown; requests: number }>(
    `WITH cutoff AS (SELECT writer_version_cutoff AS at FROM persistence_brain WHERE singleton=1 AND writer_version_cutoff IS NOT NULL),
    recent AS (SELECT r.*,COALESCE(r.published_at,r.completed_at) AS publication FROM persistence_requests r
      WHERE r.state='committed' AND COALESCE(r.published_at,r.completed_at)>=now()-($1::double precision*interval '1 day'))
    SELECT 'admitter' AS role,r.admitter_host_id::text AS host_id,r.principal_kind||':'||r.principal_id AS principal,
      r.admitter_version AS version,MAX(r.created_at) AS last_seen,COUNT(*)::integer AS requests
    FROM recent r CROSS JOIN cutoff c WHERE r.created_at>=c.at GROUP BY 2,3,4
    UNION ALL
    SELECT 'consumer' AS role,COALESCE(r.consumer_host_id,w.owner_host_id)::text AS host_id,r.principal_kind||':'||r.principal_id AS principal,
      r.consumer_version AS version,MAX(r.publication) AS last_seen,COUNT(*)::integer AS requests
    FROM recent r LEFT JOIN persistence_worktrees w ON w.id=r.worktree_id CROSS JOIN cutoff c WHERE r.publication>=c.at GROUP BY 2,3,4
    ORDER BY last_seen DESC`, [days]);
  return rows.map(row => ({ role: row.role, host_id: row.host_id, principal: row.principal, version: row.version,
    version_label: writerVersionLabel(row.version), last_seen: iso(row.last_seen), requests: Number(row.requests) }));
}

/** A writer the segmented-storage gate saw in its window, by the evidence it left. */
export interface SegmentedGateWriter {
  /**
   * admitter / consumer: a managed write's admitting and publishing binary (persistence_requests); importer: a run
   * logged in ingest_log (gbrain import, sync, connectors, facts); resident: a live persistence consumer
   * (serve, sync, jobs, autopilot, mcp; Postgres only).
   */
  role: 'admitter' | 'consumer' | 'importer' | 'resident';
  host_id: string | null; principal: string; version: string | null; version_label: string;
  /** The rows carried the segment-reader mark (migration v254), which only binaries that read segmented pages write. */
  segment_reader: boolean;
  last_seen: string | null; requests: number;
  /** The earliest of the rows in the window (a resident: the earliest process start). */
  first_seen: string | null;
}

/**
 * Writers seen in the last `days` that keep segmented storage off (`floor`: page-body/writer-floor.ts
 * SEGMENTED_WRITER_FLOOR): evidence without the segment-reader mark (an older binary inserts NULL into a column it does
 * not know; rows from before v254 count too), or marked evidence stamped below `floor` (an unparsable or missing stamp
 * counts as below) from any role. Both are needed: a version string cannot tell a build with segment readers from a
 * build of the same version without them, so an unmarked writer blocks whatever its version, and a release below the
 * floor may write the mark (v0.60.290.0 does). Admitters count in any state, so a failed or still-queued request of an
 * older binary is seen as well. The ingest log is read in two arms, unmarked and marked rows, each over its
 * window on its partial index (ingest_log_unmarked_idx, v254; ingest_log_marked_idx, v259), so the read never
 * scans the whole log. Not seen: an older binary that writes neither a request nor an
 * ingest-log row (a single-page put on a brain without managed persistence, a run that dies before logging), and
 * one-shot readers and exporters, which write nothing.
 */
export async function segmentedGateWriters(engine: Pick<BrainEngine, 'readSegmentedGateEvidence'>, days: number, floor: string): Promise<SegmentedGateWriter[]> {
  return (await segmentedGateEvidence(engine, days)).filter(row => !row.segment_reader || writerVersionBelowFloor(row.version, floor));
}

/** Every writer the gate read in the last `days`, passing or not, grouped as `segmentedGateWriters` groups them. */
export async function segmentedGateEvidence(engine: Pick<BrainEngine, 'readSegmentedGateEvidence'>, days: number): Promise<SegmentedGateWriter[]> {
  // An engine without raw SQL has no request journal or ingest log for an older writer to have left rows in.
  if (lacksRawSql(engine)) return [];
  return (await engine.readSegmentedGateEvidence(days)).map(row => labelled(row));
}
