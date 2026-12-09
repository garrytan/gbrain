import type { FenceHoldRow } from '../../engine-sql/fence-holds.ts';
import { storeCall, type StoreMember } from './common.ts';
export const listFenceHoldRows: StoreMember<[sourceIds: readonly string[], kinds: readonly string[], ownerKey?: string], FenceHoldRow[]> =
  async (brain, sourceIds, kinds, ownerKey) => storeCall({ member: 'listFenceHoldRows' },
    () => brain.listFenceHoldRows([...sourceIds], [...kinds], ownerKey ?? null));

export const lockGenerationKey: StoreMember<[lockKey: string], void> = async () => {};
