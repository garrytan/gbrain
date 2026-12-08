import type { RepairBusyRows } from '../../engine-sql/repair-busy.ts';
import { storeCall, type StoreMember } from './common.ts';

export const requestGitHoldRetry: StoreMember<[sourceId: string, incarnation: string, paths: readonly string[], requestedAt: string], void> =
  async (brain, sourceId, incarnation, paths, requestedAt) => {
    await storeCall({ member: 'requestGitHoldRetry', sourceId }, () => brain.requestGitHoldRetry(sourceId, incarnation, [...paths], requestedAt));
  };

export const readRepairBusyRows: StoreMember<[sourceId: string, incarnation: string], RepairBusyRows> = async (brain, sourceId, incarnation) =>
  await storeCall({ member: 'readRepairBusyRows', sourceId }, () => brain.readRepairBusyRows(sourceId, incarnation)) as RepairBusyRows;
