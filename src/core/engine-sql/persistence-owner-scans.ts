import type { LegacyUnscopedRead } from './brands.ts';
import type { QueryOpts } from './executor.ts';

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

export const SOURCE_LAST_COMMITS_SQL = 'SELECT last_commit FROM sources WHERE id=ANY($1::text[]) ORDER BY id COLLATE "C"';

export function listSourceLastCommits(exec: LegacyUnscopedRead, sourceIds: readonly string[], opts?: QueryOpts): Promise<{ last_commit: string | null }[]> {
  return exec.executeRaw<{ last_commit: string | null }>(SOURCE_LAST_COMMITS_SQL, [sourceIds], opts);
}
