
import { storeCall, type StoreMember } from './common.ts';

export const requestGitHoldRetry: StoreMember<[sourceId: string, incarnation: string, paths: readonly string[], requestedAt: string], void> =
  async (brain, sourceId, incarnation, paths, requestedAt) => {
    await storeCall({ member: 'requestGitHoldRetry', sourceId }, () => brain.requestGitHoldRetry(sourceId, incarnation, [...paths], requestedAt));
  };
