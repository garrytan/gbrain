/**
 * The two notifier writes a sync makes where it advances a source's last_commit (BrainEngine recordNotifierSyncerHost and
 * pruneSatisfiedWantedMarkers; SQL in engine-sql/notifier.ts), served by gbrain-store `notifier`.
 */
import type { NotifierLeaseClaim, NotifierLeaseClaimInput, NotifierLeaseHolder } from '../../engine-sql/notifier.ts';
import { storeCall, type StoreMember } from './common.ts';

export const recordNotifierSyncerHost: StoreMember<[sourceId: string, hostId: string], void> = async (brain, sourceId, hostId) => {
  await storeCall({ member: 'recordNotifierSyncerHost', sourceId }, () => brain.recordNotifierSyncerHost(sourceId, hostId));
};

export const pruneSatisfiedWantedMarkers: StoreMember<[sourceIds: string[]], void> = async (brain, sourceIds) => {
  await storeCall({ member: 'pruneSatisfiedWantedMarkers' }, () => brain.pruneSatisfiedWantedMarkers([...sourceIds]));
};

/** The store stamps microseconds; the SQL engines read an expiry back as a millisecond ISO string. */
const msHolder = (h: NotifierLeaseHolder): NotifierLeaseHolder => ({ ...h, expires_at: new Date(h.expires_at).toISOString() });

/** The fencing token when this resident owns the host's lease, else the live holder. */
export const claimNotifierLease: StoreMember<[l: NotifierLeaseClaimInput], NotifierLeaseClaim> = async (brain, l) => {
  const claim = await storeCall({ member: 'claimNotifierLease' }, () =>
    brain.claimNotifierLease({ hostId: l.hostId, ownerId: l.ownerId, kind: l.kind, pid: l.pid, leaseMs: l.leaseMs })) as NotifierLeaseClaim;
  if (claim.owner || claim.holder === null) return claim;
  return { owner: false, holder: msHolder(claim.holder) };
};
