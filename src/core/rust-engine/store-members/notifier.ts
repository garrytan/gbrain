/**
 * The two notifier writes a sync makes where it advances a source's last_commit (BrainEngine recordNotifierSyncerHost and
 * pruneSatisfiedWantedMarkers; SQL in engine-sql/notifier.ts), served by gbrain-store `notifier`.
 */
import { storeCall, type StoreMember } from './common.ts';

export const recordNotifierSyncerHost: StoreMember<[sourceId: string, hostId: string], void> = async (brain, sourceId, hostId) => {
  await storeCall({ member: 'recordNotifierSyncerHost', sourceId }, () => brain.recordNotifierSyncerHost(sourceId, hostId));
};

export const pruneSatisfiedWantedMarkers: StoreMember<[sourceIds: string[]], void> = async (brain, sourceIds) => {
  await storeCall({ member: 'pruneSatisfiedWantedMarkers' }, () => brain.pruneSatisfiedWantedMarkers([...sourceIds]));
};
