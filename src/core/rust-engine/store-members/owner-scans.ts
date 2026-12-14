import type { OverdueHoldKind, OverdueHoldLock } from '../../engine-sql/persistence-owner-scans.ts';
import { requestRow, withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

/** `persistence.refresh_barrier_max_wait_ms` as the SQL reads it: `value ~ '^[1-9][0-9]{0,14}$'`, then `::double precision`, else 900000. */
export const readRefreshBarrierMaxWaitMs: StoreMember<[opts?: { signal?: AbortSignal }], number> = async brain => {
  const value = await storeCall({ member: 'readRefreshBarrierMaxWaitMs' }, () => brain.getConfig('persistence.refresh_barrier_max_wait_ms')) as string | null;
  return typeof value === 'string' && /^[1-9][0-9]{0,14}$/.test(value) ? Number(value) : 900000;
};

/** Postgres's earliest timestamp, 4714-11-24 00:00 BC, in Unix ms. */
const MIN_TIMESTAMP_MS = -210_866_803_200_000;

/**
 * The deferred writes on worktrees `hostId` owns whose `hold` is past `maxWaitMs`, in sequence order, at most 100, as
 * `r.*`. The statement's cutoff (`now()-(wait*interval '1 millisecond')`, and for an import hold the ceiling
 * `GREATEST(wait*4,14400000)`) fails with 22008 once it leaves the timestamp range and a row reaches it. The store
 * saturates the cutoff instead, so when it is out of range the adapter fails the same way if any row meets the scan's
 * other conditions (the store's scan with no wait).
 */
export const listOverdueHeldWrites: StoreMember<[hostId: string, maxWaitMs: number, hold: OverdueHoldKind, opts?: { signal?: AbortSignal }], Record<string, unknown>[]> =
  async (brain, hostId, maxWaitMs, hold) => {
    const scan = async (wait: number) => (await storeCall({ member: 'listOverdueHeldWrites' }, () => brain.listOverdueHeldWrites(hostId, wait, hold)) as unknown[])
      .map(row => requestRow<Record<string, unknown>>(row)!);
    const reach = hold === 'refresh' ? maxWaitMs : Math.max(maxWaitMs * 4, 14_400_000);
    if (Date.now() - reach < MIN_TIMESTAMP_MS && (await scan(0)).length > 0) throw Object.assign(new Error('timestamp out of range'), { code: '22008' });
    return scan(maxWaitMs);
  };

/**
 * In the expiry's transaction (the store's one writer): whether the refresh row is still unreleased, or the request
 * still deferred on `importFrom`, that import still pending and the hold past `maxWaitMs`. The locks change nothing
 * here: the store runs one write transaction at a time.
 */
export const lockOverdueHold: StoreMember<[q: OverdueHoldLock], boolean> = async (brain, q) =>
  Boolean(await storeCall({ member: 'lockOverdueHold' }, () => q.hold === 'refresh'
    ? brain.lockOverdueHold('refresh', q.id)
    : brain.lockOverdueHold('import', q.id, q.importFrom, q.maxWaitMs)));

/** The oldest recovering write of each worktree `hostId` owns that is not in `excluded`, oldest update first, at most 16. */
export const listOwnerRecoveryHeads: StoreMember<[hostId: string, excluded: readonly string[], opts?: { signal?: AbortSignal; direct?: boolean }], Record<string, unknown>[]> =
  (brain, hostId, excluded) => storeCall({ member: 'listOwnerRecoveryHeads' }, () => brain.listOwnerRecoveryHeads(hostId, [...excluded])) as Promise<Record<string, unknown>[]>;

export const listSourceLastCommits: StoreMember<[sourceIds: readonly string[]], { last_commit: string | null }[]> = async (brain, sourceIds) => {
  const commits: { last_commit: string | null }[] = [];
  for (const sourceId of [...new Set(sourceIds)].sort()) {
    const row = await storeCall({ member: 'listSourceLastCommits', sourceId }, () => brain.getSource(sourceId)) as { last_commit?: string | null } | null;
    if (row) commits.push({ last_commit: row.last_commit ?? null });
  }
  return commits;
};

/** The interrupted refreshes of worktrees `hostId` owns (the store's `resumable` refresh read), `syncing` last, oldest first, at most 16, each with `stale`. */
export const listResumableRefreshes: StoreMember<[hostId: string, budgetMs: number], Record<string, unknown>[]> = async (brain, hostId, budgetMs) =>
  ((await storeCall({ member: 'listResumableRefreshes' }, () => brain.listResumableRefreshes(hostId, budgetMs))) as Record<string, unknown>[])
    .map(row => withDates(row, ['created_at', 'updated_at', 'completed_at', 'released_at']));
