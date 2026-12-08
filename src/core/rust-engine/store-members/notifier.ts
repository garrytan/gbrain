/**
 * The commit notifier members the Rust store answers (engine-sql/notifier.ts): the host lease (claimNotifierLease,
 * readNotifierLease, holdsNotifierLease, releaseNotifierLease), the host source list (listNotifierHostSourceRows), the
 * per-source state and coverage rows (readNotifierSources, writeNotifierState, writeNotifierCoverage,
 * recordNotifierSyncerHost), the freshness status rows (readNotifierStatusRows, hasNotifierCoverage) and the wanted
 * markers (upsertWantedMarker, attachWantedMarkerJob, readWantedMarkers, readDueWantedMarkers,
 * pruneSatisfiedWantedMarkers, clearWantedMarker, settleFreshnessMarker, listSourceWantedMarkers), the first due
 * time sources status reads (readFirstDue), the source shape a sync request reads (readSourceSyncShape) and the first-due
 * clock of the oldest unsynced commit (readNotifierFirstDue).
 *
 * The store keeps the lease row with Postgres's fencing rule, one notifier row per source and one marker row per source
 * and intent. It keeps no managed worktree bindings, so every source row reads `bound` false and the binding fields
 * null. Each source row reads the source's `last_commit` (advanceSourceCommit), and a freshness marker that names
 * that head is not due.
 *
 * What each member answers and why: rust/docs/store/persistence.md ("Commit notifier").
 */
import { toNotifierSourceRow, toWantedMarker } from '../../engine-sql/notifier.ts';
import type { NotifierHostSourceRow, NotifierLeaseClaim, NotifierLeaseClaimInput, NotifierLeaseHolder, NotifierSourceRow, WantedMarker } from '../../engine-sql/notifier.ts';
import { storeCall, type StoreMember } from './common.ts';

/** The store stamps microseconds; the SQL engines read an expiry back as a millisecond ISO string. */
const msHolder = (h: NotifierLeaseHolder): NotifierLeaseHolder => ({ ...h, expires_at: new Date(h.expires_at).toISOString() });

/** The fencing token when this resident owns the host's lease, else the live holder. */
export const claimNotifierLease: StoreMember<[l: NotifierLeaseClaimInput], NotifierLeaseClaim> = async (brain, l) => {
  const claim = await storeCall({ member: 'claimNotifierLease' }, () =>
    brain.claimNotifierLease({ hostId: l.hostId, ownerId: l.ownerId, kind: l.kind, pid: l.pid, leaseMs: l.leaseMs })) as NotifierLeaseClaim;
  if (claim.owner || claim.holder === null) return claim;
  return { owner: false, holder: msHolder(claim.holder) };
};

/** The host's lease row, or null when it has none. */
export const readNotifierLease: StoreMember<[hostId: string], NotifierLeaseHolder | null> = async (brain, hostId) => {
  const row = await storeCall({ member: 'readNotifierLease' }, () => brain.readNotifierLease(hostId)) as NotifierLeaseHolder | null;
  return row === null ? null : msHolder(row);
};

/** Expires the owner's own lease now, in one store write. */
export const releaseNotifierLease: StoreMember<[hostId: string, ownerId: string], void> = async (brain, hostId, ownerId) => {
  await storeCall({ member: 'releaseNotifierLease' }, () => brain.releaseNotifierLease(hostId, ownerId));
};

/** Every source that is not archived, in id order. */
export const listNotifierHostSourceRows: StoreMember<[], NotifierHostSourceRow[]> = (brain) =>
  storeCall({ member: 'listNotifierHostSourceRows' }, () => brain.listNotifierHostSourceRows());

/** The per-source rows of `sourceIds` (every row when null), in source id order. */
export const readNotifierSources: StoreMember<[sourceIds: string[] | null], NotifierSourceRow[]> = async (brain, sourceIds) =>
  (await storeCall({ member: 'readNotifierSources' }, () => brain.readNotifierSources(sourceIds)) as Array<Record<string, unknown>>).map(toNotifierSourceRow);

/** The host that advanced a classic source; nothing is written when it did not change. */
export const recordNotifierSyncerHost: StoreMember<[sourceId: string, hostId: string], void> = async (brain, sourceId, hostId) => {
  await storeCall({ member: 'recordNotifierSyncerHost' }, () => brain.recordNotifierSyncerHost(sourceId, hostId));
};

type Rows = Array<Record<string, unknown>>;

/** The markers of `sourceIds` (every marker when null), oldest first, at most 1000. */
export const readWantedMarkers: StoreMember<[sourceIds: string[] | null], WantedMarker[]> = async (brain, sourceIds) =>
  (await storeCall({ member: 'readWantedMarkers' }, () => brain.readWantedMarkers(sourceIds)) as Rows).map(toWantedMarker);

/** Deletes the freshness and pull markers that name the head the source reached, in one store write. */
export const pruneSatisfiedWantedMarkers: StoreMember<[sourceIds: string[]], void> = async (brain, sourceIds) => {
  await storeCall({ member: 'pruneSatisfiedWantedMarkers' }, () => brain.pruneSatisfiedWantedMarkers(sourceIds));
};
