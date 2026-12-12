/**
 * The two notifier writes a sync makes where it advances a source's last_commit (BrainEngine recordNotifierSyncerHost and
 * pruneSatisfiedWantedMarkers; SQL in engine-sql/notifier.ts), served by gbrain-store `notifier`.
 */
import type { NotifierHostSourceRow, NotifierLeaseClaim, NotifierLeaseClaimInput, NotifierLeaseHolder } from '../../engine-sql/notifier.ts';
import { storeCall, type StoreMember } from './common.ts';
import { checkPgIntegers } from './pg-integer.ts';

export const recordNotifierSyncerHost: StoreMember<[sourceId: string, hostId: string], void> = async (brain, sourceId, hostId) => {
  await storeCall({ member: 'recordNotifierSyncerHost', sourceId }, () => brain.recordNotifierSyncerHost(sourceId, hostId));
};

export const pruneSatisfiedWantedMarkers: StoreMember<[sourceIds: string[]], void> = async (brain, sourceIds) => {
  await storeCall({ member: 'pruneSatisfiedWantedMarkers' }, () => brain.pruneSatisfiedWantedMarkers([...sourceIds]));
};

/** The store stamps microseconds; the SQL engines read an expiry back as a millisecond ISO string. */
const msHolder = (h: NotifierLeaseHolder): NotifierLeaseHolder => ({ ...h, expires_at: new Date(h.expires_at).toISOString() });

/**
 * The fencing token when this resident owns the host's lease, else the live holder. The SQL binds pid to an integer
 * column and the rounded lease length through `::int`, so each is checked as int4 first, in parameter order.
 */
export const claimNotifierLease: StoreMember<[l: NotifierLeaseClaimInput], NotifierLeaseClaim> = async (brain, l) => {
  checkPgIntegers('int4', l.pid, Math.max(1, Math.round(l.leaseMs)));
  const claim = await storeCall({ member: 'claimNotifierLease' }, () =>
    brain.claimNotifierLease({ hostId: l.hostId, ownerId: l.ownerId, kind: l.kind, pid: l.pid, leaseMs: l.leaseMs })) as NotifierLeaseClaim;
  if (claim.owner || claim.holder === null) return claim;
  return { owner: false, holder: msHolder(claim.holder) };
};

/**
 * Every source that is not archived, in id order. Named limit: the store keeps no managed worktree bindings, so every row
 * reads `bound` false and `owner` and `root` null (rust/docs/store/persistence.md, "Commit notifier").
 */
export const listNotifierHostSourceRows: StoreMember<[], NotifierHostSourceRow[]> = (brain) =>
  storeCall({ member: 'listNotifierHostSourceRows' }, () => brain.listNotifierHostSourceRows()) as Promise<NotifierHostSourceRow[]>;

/** The fencing check: the lease is still the owner's, with its fence, and unexpired. */
export const holdsNotifierLease: StoreMember<[hostId: string, ownerId: string, fence: number], boolean> = (brain, hostId, ownerId, fence) =>
  storeCall({ member: 'holdsNotifierLease' }, () => brain.holdsNotifierLease(hostId, ownerId, fence)) as Promise<boolean>;

/** Expires the owner's own lease now, in one store write. */
export const releaseNotifierLease: StoreMember<[hostId: string, ownerId: string], void> = async (brain, hostId, ownerId) => {
  await storeCall({ member: 'releaseNotifierLease' }, () => brain.releaseNotifierLease(hostId, ownerId));
};
