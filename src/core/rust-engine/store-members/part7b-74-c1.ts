/** Part 7b (7.4, group c1): the Rust store adapters for the members in engine-members/part7b-74-c1.ts. */
import { checkedRepairFilter, type GenerationRepairFilter } from '../../engine-sql/generation-repair.ts';
import { checkMaintenanceJob, checkSyncHoldCode, type GenerationRepairItemRow, type HeldGenerationProposalRow, type MAINTENANCE_JOB, type RestorableGenerationRow, type SyncHoldCode, type UnmatchedGenerationRow } from '../../engine-sql/part7b-74-c1.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { listSourceCheckpointRecords } from './fence-repair-records.ts';
import { checkPgIntegerList } from './pg-integer.ts';

export const readGenerationItemsByIds: StoreMember<[generationIds: readonly number[]], GenerationRepairItemRow[]> = async (brain, generationIds) => {
  checkPgIntegerList('int8', generationIds);
  return storeCall({ member: 'readGenerationItemsByIds' }, () => brain.readGenerationItemsByIds([...generationIds]));
};

export const listUnmatchedGenerationRows: StoreMember<[sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter], UnmatchedGenerationRow[]> =
  async (brain, sourceIds, kind, filter) => {
    const checked = checkedRepairFilter(filter);
    return storeCall({ member: 'listUnmatchedGenerationRows' }, () => brain.listUnmatchedGenerationRows([...sourceIds], kind, { ...checked }));
  };

export const listRestorableGenerationRows: StoreMember<[sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter], RestorableGenerationRow[]> =
  async (brain, sourceIds, kind, filter) => {
    const checked = checkedRepairFilter(filter);
    return storeCall({ member: 'listRestorableGenerationRows' }, () => brain.listRestorableGenerationRows([...sourceIds], kind, { ...checked }));
  };

export const readHeldGenerationProposal: StoreMember<[id: number], HeldGenerationProposalRow | null> = async (brain, id) =>
  storeCall({ member: 'readHeldGenerationProposal' }, () => brain.readHeldGenerationProposal(id));

export const readLastFinishedJobAt: StoreMember<[name: typeof MAINTENANCE_JOB], string | null> = async (brain, name) => {
  checkMaintenanceJob(name);
  return storeCall({ member: 'readLastFinishedJobAt' }, () => brain.readLastFinishedJobAt(name)) as Promise<string | null>;
};

/** `min(held_at)` over the asked sources' `sync-hold` records with hold code `code`; `held_at` is an ISO instant, so text order is time order. */
export const readOldestSyncHoldAt: StoreMember<[code: SyncHoldCode, sourceIds: readonly string[]], string | null> = async (brain, code, sourceIds) => {
  checkSyncHoldCode(code);
  let oldest: string | null = null;
  for (const { record } of await listSourceCheckpointRecords(brain, 'sync-hold', sourceIds)) {
    const row = record as Record<string, unknown> | null;
    if (row?.code !== code) continue;
    const at = row.held_at;
    if (at == null) continue;
    if (typeof at !== 'string') refuseMember('readOldestSyncHoldAt', 'a held_at that is not text');
    if (oldest === null || at < oldest) oldest = at;
  }
  return oldest;
};
