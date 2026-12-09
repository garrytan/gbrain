import type { GenerationRowKey, HeldGenerationRow } from '../../engine-sql/derived-generations.ts';
import { checkHeldGenerationRow } from '../../engine-sql/derived-generations.ts';
import { storeCall, type StoreMember } from './common.ts';

/** Records `row` as the key's held row: the same hold counts one more attempt, another hold replaces it. */
export const recordHeldGenerationRow: StoreMember<[key: GenerationRowKey, row: HeldGenerationRow], void> = async (brain, key, row) => {
  checkHeldGenerationRow(row);
  await storeCall({ member: 'recordHeldGenerationRow', sourceId: key.sourceId }, () => brain.recordHeldGenerationRow(key, row));
};
