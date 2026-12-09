import { storeCall, type StoreMember } from './common.ts';

/** last_sync_at is the store's clock, not a database `now()` (rust/docs/store/sources.md). */
export const advanceSourceCommit: StoreMember<[sourceId: string, commit: string, newestContentAt?: string | null], void> = async (brain, sourceId, commit, newestContentAt) => {
  await storeCall({ member: 'advanceSourceCommit', sourceId }, () => brain.advanceSourceCommit(sourceId, commit, newestContentAt !== undefined, newestContentAt ?? null));
};
