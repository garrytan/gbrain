/**
 * The commit notifier's host lease, host source list, per-source state and coverage, and the freshness status rows
 * (migration v262 tables). notifier/store.ts (the lease, readNotifierSources, writeState, writeCoverage,
 * recordSyncerHost), notifier/resident.ts listHostSources and notifier/status.ts (readRows, freshnessReported) sent
 * these statements through `executeRaw`; the SQL text is theirs, unchanged.
 *
 * - The lease (`sync_notifier_leases`): one owner per host. A claim wins when the row is free, expired or already the
 *   caller's; a takeover bumps the fencing token. A lost claim reads the current holder. The owner re-checks its token
 *   before each start (holdsNotifierLease) and expires the row on a clean stop (releaseNotifierLease).
 * - The host source list: every source that is not archived, in id order, with its managed binding, the worktree's
 *   owner host and checkout root, and the classic syncer host. notifier/resident.ts decides what the host watches.
 * - Per-source state and coverage (`sync_notifier_sources`): one row per source, written only for a source that exists.
 *   A state write is one transition (writeNotifierState); a coverage write records the observed HEAD, the detection
 *   mode and the owner (writeNotifierCoverage); the syncer write records the host that advanced a classic source and
 *   writes nothing when it did not change (recordNotifierSyncerHost).
 * - The status rows (readNotifierStatusRows): each source that is not archived, with its notifier row, whether the
 *   owner host's lease is live, and how many wanted markers are still due. The freshness notice and the sync status
 *   notifier block read them.
 * - Wanted markers (`sync_wanted_markers`): one row per source and intent class, written only for a source that exists.
 *   An upsert bumps `generation` and keeps `first_due_at` unless the source was re-created; a drainer deletes a row only
 *   at the generation it read (clearWantedMarker, settleFreshnessMarker). A freshness marker is due while its
 *   wanted_head is null or differs from the source's last_commit; pull and full markers are due until a run clears them.
 *   notifier/store.ts (upsertMarker, attachMarkerJob, readMarkers, readDueMarkers, pruneSatisfiedMarkers, clearMarker,
 *   settleMarkers) and notifier/status.ts readNotifierBlock sent these statements through `executeRaw`.
 */
import type { SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';

/** The executor the notifier statements need: master's `executeRaw` path. */
type RawExec = Pick<SqlExecutor, 'executeRaw'>;

export type NotifierState = 'idle' | 'due' | 'running' | 'retry' | 'operator_blocked';
export type DetectionMode = 'watch' | 'poll';

/** One source as the freshness notice and the sync status notifier block read it (readNotifierStatusRows). */
export interface NotifierStatusRow {
  id: string;
  last_commit: string | null;
  state: NotifierState | null;
  reason: string | null;
  first_due_at: string | null;
  attempts: number | null;
  next_retry_at: string | null;
  last_error_code: string | null;
  last_error: string | null;
  last_error_at: string | null;
  trace_path: string | null;
  observed_head: string | null;
  observed_at: string | null;
  detection_mode: DetectionMode | null;
  owner_host_id: string | null;
  owner_kind: string | null;
  owner_pid: number | null;
  owner_seen_at: string | null;
  /** The owner host's notifier lease has not expired. */
  lease_live: boolean;
  lease_expires_at: string | null;
  /** Wanted markers of the source that still ask for work. */
  due_markers: number;
}

const iso = (v: unknown): string | null => v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();
const num = (v: unknown): number => typeof v === 'number' ? v : Number(v);
const optNum = (v: unknown): number | null => v === null || v === undefined ? null : num(v);
const optStr = (v: unknown): string | null => v === null || v === undefined ? null : String(v);
/** notifier/status.ts's reading of a boolean column. */
const truthy = (v: unknown): boolean => v === true || v === 't' || v === 1;

/** A status row with its timestamps as ISO strings and its counts as numbers (the Rust store's member maps its rows here too). */
export function toNotifierStatusRow(row: Record<string, unknown>): NotifierStatusRow {
  return {
    id: String(row.id), last_commit: optStr(row.last_commit), state: row.state ? row.state as NotifierState : null, reason: optStr(row.reason),
    first_due_at: iso(row.first_due_at), attempts: optNum(row.attempts), next_retry_at: iso(row.next_retry_at),
    last_error_code: optStr(row.last_error_code), last_error: optStr(row.last_error), last_error_at: iso(row.last_error_at),
    trace_path: optStr(row.trace_path), observed_head: optStr(row.observed_head), observed_at: iso(row.observed_at),
    detection_mode: row.detection_mode ? row.detection_mode as DetectionMode : null, owner_host_id: optStr(row.owner_host_id),
    owner_kind: optStr(row.owner_kind), owner_pid: optNum(row.owner_pid), owner_seen_at: iso(row.owner_seen_at),
    lease_live: truthy(row.lease_live), lease_expires_at: iso(row.lease_expires_at), due_markers: num(row.due_markers ?? 0),
  };
}

/** Each source of `sourceIds` (every source when null) that is not archived, in id order, at most 200, with its notifier status. */
export async function readNotifierStatusRows(exec: LegacyUnscopedRead, sourceIds: string[] | null): Promise<NotifierStatusRow[]> {
  const rows = await exec.executeRaw<Record<string, unknown>>(
    `SELECT s.id, s.last_commit, n.state, n.reason, n.first_due_at, n.attempts, n.next_retry_at, n.last_error_code, n.last_error, n.last_error_at,
            n.trace_path, n.observed_head, n.observed_at, n.detection_mode, n.owner_host_id, n.owner_kind, n.owner_pid, n.owner_seen_at,
            EXISTS (SELECT 1 FROM sync_notifier_leases l WHERE l.host_id = n.owner_host_id AND l.expires_at > now()) AS lease_live,
            (SELECT l.expires_at FROM sync_notifier_leases l WHERE l.host_id = n.owner_host_id) AS lease_expires_at,
            (SELECT count(*) FROM sync_wanted_markers m WHERE m.source_id = s.id
               AND (m.intent <> 'freshness' OR m.wanted_head IS NULL OR m.wanted_head IS DISTINCT FROM s.last_commit)) AS due_markers
       FROM sources s LEFT JOIN sync_notifier_sources n ON n.source_id = s.id
      WHERE NOT s.archived AND ($1::text[] IS NULL OR s.id = ANY($1::text[]))
      ORDER BY s.id COLLATE "C" LIMIT 200`, [sourceIds]);
  return rows.map(toNotifierStatusRow);
}

/** The host's lease row as a lost claim sees it. */
export interface NotifierLeaseHolder { owner_id: string; fence: number; resident_kind: string; pid: number | null; expires_at: string; live: boolean }

/** `claimNotifierLease(l)`: the resident's host, owner token, kind, pid and lease length in milliseconds. */
export interface NotifierLeaseClaimInput { hostId: string; ownerId: string; kind: string; pid: number; leaseMs: number }

/** The fencing token when the caller owns the lease, else the current holder (null when the row went away). */
export type NotifierLeaseClaim = { owner: true; fence: number } | { owner: false; holder: NotifierLeaseHolder | null };

/** Claims or renews the host's notifier lease: the fencing token when this resident owns it, else the current holder. */
export async function claimNotifierLease(exec: RawExec, l: NotifierLeaseClaimInput): Promise<NotifierLeaseClaim> {
  const [won] = await exec.executeRaw<{ fence: unknown }>(
    `INSERT INTO sync_notifier_leases (host_id, owner_id, fence, resident_kind, pid, renewed_at, expires_at)
     VALUES ($1, $2, 1, $3, $4, now(), now() + $5::int * interval '1 millisecond')
     ON CONFLICT (host_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, resident_kind = EXCLUDED.resident_kind, pid = EXCLUDED.pid,
       fence = sync_notifier_leases.fence + CASE WHEN sync_notifier_leases.owner_id = EXCLUDED.owner_id THEN 0 ELSE 1 END,
       renewed_at = now(), expires_at = EXCLUDED.expires_at
     WHERE sync_notifier_leases.owner_id = EXCLUDED.owner_id OR sync_notifier_leases.expires_at <= now()
     RETURNING fence`, [l.hostId, l.ownerId, l.kind, l.pid, Math.max(1, Math.round(l.leaseMs))]);
  if (won) return { owner: true, fence: num(won.fence) };
  return { owner: false, holder: await readNotifierLease(exec, l.hostId) };
}

/** The fencing check before a start: the host's lease is still `ownerId`'s, with the token it claimed, and unexpired. */
export async function holdsNotifierLease(exec: RawExec, hostId: string, ownerId: string, fence: number): Promise<boolean> {
  const rows = await exec.executeRaw<{ host_id: string }>(
    'SELECT host_id FROM sync_notifier_leases WHERE host_id = $1 AND owner_id = $2 AND fence = $3 AND expires_at > now()', [hostId, ownerId, fence]);
  return rows.length > 0;
}

/** Expires the host's lease now, only while `ownerId` still holds it, so a clean stop hands over at once. */
export async function releaseNotifierLease(exec: RawExec, hostId: string, ownerId: string): Promise<void> {
  await exec.executeRaw('UPDATE sync_notifier_leases SET expires_at = now() WHERE host_id = $1 AND owner_id = $2', [hostId, ownerId]);
}

/** One source as the resident's host source list reads it: its checkout, managed binding and recorded syncer host. */
export interface NotifierHostSourceRow { id: string; local_path: string | null; last_commit: string | null; bound: boolean; owner: string | null; root: string | null; syncer: string | null; config: unknown }

/** Every source that is not archived, with its managed binding (owner host and root) and recorded syncer host, in id order. */
export async function listNotifierHostSourceRows(exec: LegacyUnscopedRead): Promise<NotifierHostSourceRow[]> {
  const rows = await exec.executeRaw<Record<string, unknown>>(
    `SELECT s.id, s.local_path, s.last_commit, (b.source_id IS NOT NULL) AS bound, w.owner_host_id::text AS owner, h.local_path AS root, n.syncer_host_id AS syncer, s.config
       FROM sources s
       LEFT JOIN persistence_source_bindings b ON b.source_id = s.id AND b.source_incarnation = s.incarnation
       LEFT JOIN persistence_worktrees w ON w.id = b.worktree_id
       LEFT JOIN persistence_host_bindings h ON h.worktree_id = w.id AND h.host_id = w.owner_host_id
       LEFT JOIN sync_notifier_sources n ON n.source_id = s.id
      WHERE NOT s.archived ORDER BY s.id`);
  return rows.map(r => ({ id: String(r.id), local_path: optStr(r.local_path), last_commit: optStr(r.last_commit), bound: r.bound === true || r.bound === 't',
    owner: optStr(r.owner), root: optStr(r.root), syncer: optStr(r.syncer), config: r.config }));
}

/** The host's lease row, or null when it has none. */
export async function readNotifierLease(exec: RawExec, hostId: string): Promise<NotifierLeaseHolder | null> {
  const [row] = await exec.executeRaw<Record<string, unknown>>(
    'SELECT owner_id, fence, resident_kind, pid, expires_at, expires_at > now() AS live FROM sync_notifier_leases WHERE host_id = $1', [hostId]);
  return row ? { owner_id: String(row.owner_id), fence: num(row.fence), resident_kind: String(row.resident_kind),
    pid: optNum(row.pid), expires_at: iso(row.expires_at)!, live: row.live === true || row.live === 't' } : null;
}

/** Records the host that advanced a classic source's last_commit; writes nothing when it did not change or the source does not exist. */
export async function recordNotifierSyncerHost(exec: RawExec, sourceId: string, hostId: string): Promise<void> {
  await exec.executeRaw(
    `INSERT INTO sync_notifier_sources (source_id, source_incarnation, syncer_host_id, syncer_recorded_at, updated_at)
     SELECT s.id, s.incarnation::text, $2, now(), now() FROM sources s WHERE s.id = $1
     ON CONFLICT (source_id) DO UPDATE SET syncer_host_id = EXCLUDED.syncer_host_id, syncer_recorded_at = now(), updated_at = now()
     WHERE sync_notifier_sources.syncer_host_id IS DISTINCT FROM EXCLUDED.syncer_host_id`, [sourceId, hostId]);
}

/** Deletes the freshness and pull markers of `sourceIds` that name the head the source already reached. */
export async function pruneSatisfiedWantedMarkers(exec: RawExec, sourceIds: string[]): Promise<void> {
  await exec.executeRaw(
    `DELETE FROM sync_wanted_markers m USING sources s WHERE m.source_id = s.id AND m.source_id = ANY($1::text[])
       AND m.intent IN ('freshness','pull') AND m.wanted_head IS NOT NULL AND m.wanted_head = s.last_commit`, [sourceIds]);
}

/** Whether a resident has recorded coverage for any source (the freshness notice turns on with it). */
export async function hasNotifierCoverage(exec: RawExec): Promise<boolean> {
  const [row] = await exec.executeRaw<{ covered: unknown }>('SELECT EXISTS (SELECT 1 FROM sync_notifier_sources WHERE observed_at IS NOT NULL) AS covered');
  return truthy(row?.covered);
}

/** One source's persisted first due time (`readFirstDue`): the notifier row's observed head and due time. */
export interface FirstDueRow { source_id: string; observed_head: string | null; first_due_at: unknown }

/**
 * Per source of `sourceIds` that exists: the notifier row's observed head, and the earlier of its first_due_at (when
 * the row is not idle) and the oldest due freshness marker's, both of the source's current incarnation only.
 * sync-pending.ts readFirstDue sent this statement through `executeRaw`; the SQL text is its, unchanged.
 */
export async function readFirstDue(exec: RawExec, sourceIds: string[]): Promise<FirstDueRow[]> {
  return exec.executeRaw<FirstDueRow>(
    `SELECT s.id AS source_id, n.observed_head,
              LEAST(CASE WHEN n.state <> 'idle' THEN n.first_due_at END,
                    (SELECT min(m.first_due_at) FROM sync_wanted_markers m WHERE m.source_id = s.id AND m.intent = 'freshness'
                       AND m.source_incarnation IS NOT DISTINCT FROM s.incarnation::text
                       AND (m.wanted_head IS NULL OR m.wanted_head IS DISTINCT FROM s.last_commit))) AS first_due_at
         FROM sources s LEFT JOIN sync_notifier_sources n ON n.source_id = s.id AND n.source_incarnation IS NOT DISTINCT FROM s.incarnation::text
        WHERE s.id = ANY($1::text[])`, [sourceIds]);
}
