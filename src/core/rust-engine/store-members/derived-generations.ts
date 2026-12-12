import type { GenerationRowKey, LiveGenerationRow } from '../../engine-sql/derived-generations.ts';
import { checkedRepairFilter, type GenerationRepairFilter, type HeldGenerationListRow } from '../../engine-sql/generation-repair.ts';
import { storeCall, type StoreMember } from './common.ts';
export const readLiveGenerationRow: StoreMember<[key: GenerationRowKey], LiveGenerationRow | null> = async (brain, key) =>
  storeCall({ member: 'readLiveGenerationRow', sourceId: key.sourceId }, () => brain.readLiveGenerationRow(key));

export const readGenerationRestored: StoreMember<[key: GenerationRowKey], boolean> = async (brain, key) =>
  storeCall({ member: 'readGenerationRestored', sourceId: key.sourceId }, () => brain.readGenerationRestored(key));

export const clearTieHeldGenerationRows: StoreMember<[sourceId: string, kind: string, ownerPrefix: string], void> = async (brain, sourceId, kind, ownerPrefix) => {
  await storeCall({ member: 'clearTieHeldGenerationRows', sourceId }, () => brain.clearTieHeldGenerationRows(sourceId, kind, ownerPrefix));
};

export const listHeldGenerationRows: StoreMember<[sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter], HeldGenerationListRow[]> =
  async (brain, sourceIds, kind, filter) => {
    const checked = checkedRepairFilter(filter);
    return storeCall({ member: 'listHeldGenerationRows' }, () => brain.listHeldGenerationRows([...sourceIds], kind, { ...checked }));
  };

import type { HeldGenerationRow } from '../../engine-sql/derived-generations.ts';
import { checkHeldGenerationRow } from '../../engine-sql/derived-generations.ts';
import { checkPgInteger } from './pg-integer.ts';
export const recordHeldGenerationRow: StoreMember<[key: GenerationRowKey, row: HeldGenerationRow], void> = async (brain, key, row) => {
  checkHeldGenerationRow(row);
  // `input_size` is a bigint column: Postgres reads the digits `String(n)` prints, so past 2^53 the store needs the same text.
  if (row.inputSize != null) checkPgInteger('int8', row.inputSize);
  await storeCall({ member: 'recordHeldGenerationRow', sourceId: key.sourceId }, () => brain.recordHeldGenerationRow(key, row));
};
