import type { LegacyUnscopedRead } from './brands.ts';
import type { QueryOpts, SqlExecutor } from './executor.ts';

export const overdueDeferredFrom = (host: string, maxWait: string) => `JOIN persistence_worktrees w ON w.id=r.worktree_id
    JOIN persistence_worktree_refreshes f ON f.id=r.deferred_refresh_id
    WHERE w.owner_host_id=${host}::uuid AND r.state='deferred' AND f.released_at IS NULL AND r.created_at<now()-(${maxWait}*interval '1 millisecond')`;

const HOLD_CEILING_LIMITS = 4;

const HOLD_CEILING_FLOOR_MS = 4 * 60 * 60_000;

const holdCeiling = (maxWait: string) => `GREATEST(${maxWait}*${HOLD_CEILING_LIMITS},${HOLD_CEILING_FLOOR_MS})`;

export const holdOverdue = (maxWait: string) => `(r.updated_at<now()-(${maxWait}*interval '1 millisecond') OR r.created_at<now()-(${holdCeiling(maxWait)}*interval '1 millisecond'))`;

export const overdueImportFrom = (host: string, maxWait: string) => `JOIN persistence_worktrees w ON w.id=r.worktree_id JOIN sources s ON s.id=r.source_id
    WHERE w.owner_host_id=${host}::uuid AND r.state='deferred' AND r.deferred_import_from IS NOT NULL AND COALESCE(s.last_commit,'')=r.deferred_import_from
      AND (r.deferred_refresh_id IS NULL OR EXISTS (SELECT 1 FROM persistence_worktree_refreshes f WHERE f.id=r.deferred_refresh_id AND f.released_at IS NOT NULL))
      AND ${holdOverdue(maxWait)}`;

export type OverdueHoldKind = 'refresh' | 'import';

export const OVERDUE_HELD_WRITES_SQL: Record<OverdueHoldKind, string> = {
  refresh: `SELECT r.* FROM persistence_requests r ${overdueDeferredFrom('$1', '$2::double precision')}
    ORDER BY r.sequence LIMIT 100`,
  import: `SELECT r.* FROM persistence_requests r ${overdueImportFrom('$1', '$2::double precision')}
    ORDER BY r.sequence LIMIT 100`,
};

export function listOverdueHeldWrites<R = Record<string, unknown>>(exec: LegacyUnscopedRead, hostId: string, maxWaitMs: number,
  hold: OverdueHoldKind, opts?: QueryOpts): Promise<R[]> {
  return exec.executeRaw<R>(OVERDUE_HELD_WRITES_SQL[hold], [hostId, maxWaitMs], opts);
}

/**
 * The configured refresh-barrier wait limit in ms when it is a positive integer, else 15 minutes. The one spelling: the
 * owner expiry (refresh-barrier.ts) and the idle probe (persistence-idle-probe.ts) import it.
 */
export const REFRESH_BARRIER_MAX_WAIT_EXPR_SQL = "COALESCE((SELECT CASE WHEN value ~ '^[1-9][0-9]{0,14}$' THEN value::double precision END FROM config WHERE key='persistence.refresh_barrier_max_wait_ms'), 900000)";

/** The owner expiry's wait-limit read (refresh-barrier.ts `expireDeferredWrites`), master's statement. */
export const REFRESH_BARRIER_MAX_WAIT_MS_SQL = `SELECT ${REFRESH_BARRIER_MAX_WAIT_EXPR_SQL} AS ms`;

export async function readRefreshBarrierMaxWaitMs(exec: LegacyUnscopedRead, opts?: QueryOpts): Promise<number> {
  const [config] = await exec.executeRaw<{ ms: number }>(REFRESH_BARRIER_MAX_WAIT_MS_SQL, undefined, opts);
  return Number(config?.ms ?? 900000);
}

/**
 * The expiry's recheck of a hold it scanned, in its own transaction: the refresh row still unreleased (FOR NO KEY UPDATE),
 * or the request still deferred on the same import, that import still pending and the hold still past its limit
 * (the sources row FOR SHARE). Master's statements.
 */
const IMPORT_HOLD_LOCK_HEAD = `SELECT 1 FROM persistence_requests r JOIN sources s ON s.id=r.source_id
        WHERE r.id=$1::uuid AND r.state='deferred' AND r.deferred_import_from=$2 AND COALESCE(s.last_commit,'')=r.deferred_import_from
          AND `;
export const OVERDUE_HOLD_LOCK_SQL: Record<OverdueHoldKind, string> = {
  refresh: 'SELECT 1 FROM persistence_worktree_refreshes WHERE id=$1::uuid AND released_at IS NULL FOR NO KEY UPDATE',
  import: `${IMPORT_HOLD_LOCK_HEAD}${holdOverdue('$3::double precision')} FOR SHARE OF s`,
};

/** A refresh hold names the refresh row; an import hold names the request, the import it waits on and the wait limit. */
export type OverdueHoldLock = { hold: 'refresh'; id: string } | { hold: 'import'; id: string; importFrom: string; maxWaitMs: number };

export async function lockOverdueHold(exec: SqlExecutor, q: OverdueHoldLock): Promise<boolean> {
  const [held] = q.hold === 'refresh'
    ? await exec.executeRaw(OVERDUE_HOLD_LOCK_SQL.refresh, [q.id])
    : await exec.executeRaw(OVERDUE_HOLD_LOCK_SQL.import, [q.id, q.importFrom, q.maxWaitMs]);
  return !!held;
}

// The persistence consumer's recovery scan runs this text; its indentation is the consumer's, byte for byte as master sent it.
export const OWNER_RECOVERY_HEADS_SQL = `SELECT r.id,r.source_id,r.worktree_id,r.state,r.blocked_reason FROM persistence_requests r
        JOIN persistence_worktrees w ON w.id=r.worktree_id
        WHERE w.owner_host_id=$1::uuid AND r.recovery IS NOT NULL AND NOT(r.worktree_id::text=ANY($2::text[]))
        AND NOT EXISTS (SELECT 1 FROM persistence_requests earlier WHERE earlier.worktree_id=r.worktree_id
          AND earlier.recovery IS NOT NULL AND earlier.sequence<r.sequence)
        ORDER BY r.updated_at,r.sequence LIMIT 16`;

export function listOwnerRecoveryHeads<R = Record<string, unknown>>(exec: LegacyUnscopedRead, hostId: string,
  excluded: readonly string[], opts?: QueryOpts): Promise<R[]> {
  return exec.executeRaw<R>(OWNER_RECOVERY_HEADS_SQL, [hostId, excluded], opts);
}

// The owner's topology scan (worktree-refresh.ts `resumeWorktreeRefreshes`) runs this text; its indentation is that
// caller's, byte for byte as master sent it. #9649: a syncing row that has not moved for a whole sync budget is listed
// even while its members lag.
export const RESUMABLE_REFRESHES_SQL = `SELECT f.*,f.updated_at<now()-($2::double precision*interval '1 millisecond') AS stale FROM persistence_worktree_refreshes f
    JOIN persistence_worktrees w ON w.id=f.worktree_id WHERE w.owner_host_id=$1::uuid AND f.state IN ('draining','fenced','merged','syncing') AND (f.state<>'syncing'
      OR f.updated_at<now()-($2::double precision*interval '1 millisecond') OR NOT EXISTS (SELECT 1 FROM sources s WHERE s.id=ANY(f.source_ids) AND (s.last_commit IS NULL OR s.last_commit=f.old_head)))
    ORDER BY f.state='syncing', f.created_at LIMIT 16`;

/** The interrupted refreshes of worktrees `hostId` owns, `syncing` last, oldest first, at most 16; `stale` once a row has not moved for `budgetMs`. */
export function listResumableRefreshes<R = Record<string, unknown>>(exec: LegacyUnscopedRead, hostId: string, budgetMs: number, opts?: QueryOpts): Promise<R[]> {
  return exec.executeRaw<R>(RESUMABLE_REFRESHES_SQL, [hostId, budgetMs], opts);
}

export const SOURCE_LAST_COMMITS_SQL = 'SELECT last_commit FROM sources WHERE id=ANY($1::text[]) ORDER BY id COLLATE "C"';

export function listSourceLastCommits(exec: LegacyUnscopedRead, sourceIds: readonly string[], opts?: QueryOpts): Promise<{ last_commit: string | null }[]> {
  return exec.executeRaw<{ last_commit: string | null }>(SOURCE_LAST_COMMITS_SQL, [sourceIds], opts);
}
