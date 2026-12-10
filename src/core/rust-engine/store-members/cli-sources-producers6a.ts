import { storeCall, type StoreMember } from './common.ts';

/** last_sync_at is the store's clock, not a database `now()` (rust/docs/store/sources.md). */
export const advanceSourceCommit: StoreMember<[sourceId: string, commit: string, newestContentAt?: string | null], void> = async (brain, sourceId, commit, newestContentAt) => {
  await storeCall({ member: 'advanceSourceCommit', sourceId }, () => brain.advanceSourceCommit(sourceId, commit, newestContentAt !== undefined, newestContentAt ?? null));
};

/** The native source writer shares the transaction's source exclusion. */
export const renameSource: StoreMember<[sourceId: string, name: string], boolean> = (brain, sourceId, name) =>
  storeCall({ member: 'renameSource', sourceId }, () => brain.renameSource(sourceId, name));
