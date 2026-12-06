/**
 * The generation ledger statements (engine-sql/derived-generations.ts) on a Rust brain: the store's `derived_generations`
 * family (rust/crates/gbrain-store/src/generations.rs) holds the rows and items. Each member is one store write or read,
 * so a member that throws writes nothing; inside `transaction` its writes commit or roll back with the transaction.
 * The attempt counters (`derived_generation_attempts`) and the retirement valve (`derived_generation_valve`) live in
 * the same family.
 */
import type { GenerationRowKey, LiveGenerationRow } from '../../engine-sql/derived-generations.ts';
import { checkedRepairFilter } from '../../engine-sql/generation-repair.ts';
import type { GenerationRepairFilter, HeldGenerationListRow } from '../../engine-sql/generation-repair.ts';
import { storeCall, type StoreMember } from './common.ts';

/** The live generation of `key` with its owned items, or null. */
export const readLiveGenerationRow: StoreMember<[key: GenerationRowKey], LiveGenerationRow | null> = async (brain, key) =>
  storeCall({ member: 'readLiveGenerationRow', sourceId: key.sourceId }, () => brain.readLiveGenerationRow(key));

/** Whether the key's live row is a restore. */
export const readGenerationRestored: StoreMember<[key: GenerationRowKey], boolean> = async (brain, key) =>
  storeCall({ member: 'readGenerationRestored', sourceId: key.sourceId }, () => brain.readGenerationRestored(key));

/** Deletes the `tie` held rows of `kind` in `sourceId` whose owner key starts with `ownerPrefix`. */
export const clearTieHeldGenerationRows: StoreMember<[sourceId: string, kind: string, ownerPrefix: string], void> = async (brain, sourceId, kind, ownerPrefix) => {
  await storeCall({ member: 'clearTieHeldGenerationRows', sourceId }, () => brain.clearTieHeldGenerationRows(sourceId, kind, ownerPrefix));
};

/** The held rows of `kind`, filtered, in id order. */
export const listHeldGenerationRows: StoreMember<[sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter], HeldGenerationListRow[]> =
  async (brain, sourceIds, kind, filter) => {
    const checked = checkedRepairFilter(filter);
    return storeCall({ member: 'listHeldGenerationRows' }, () => brain.listHeldGenerationRows([...sourceIds], kind, { ...checked }));
  };
