import type { GenerationRowKey, LiveGenerationRow } from '../../engine-sql/derived-generations.ts';
import { checkedRepairFilter, type GenerationRepairFilter, type HeldGenerationListRow } from '../../engine-sql/generation-repair.ts';
import type { GenerationActivationRow, GenerationAttemptCount, GenerationLedgerRow, GenerationValveRow, HeldGenerationInputRow, HeldInputRow } from '../../engine-sql/derived-generations.ts';
import { checkGenerationJsonNumbers } from '../../engine-sql/derived-generations.ts';
import type { LedgerScrubCounts } from '../../engine-sql/generation-ledger.ts';
import { checkActivationId, type GenerationActivationRecord, type GenerationActivationState, type GenerationOrphanRow, type PendingGenerationMemberRow } from '../../engine-sql/generation-activations.ts';
import type { SourceIncarnationListRow } from '../../engine-sql/generation-repair.ts';
import { storeCall, type StoreMember } from './common.ts';
// The SQL engines read the bigint columns through `Number()`; the native store hands a value past 2^53 back as a
// BigInt, so the same `Number()` here gives the same row.
export const readLiveGenerationRow: StoreMember<[key: GenerationRowKey], LiveGenerationRow | null> = async (brain, key) => {
  const row = await storeCall<LiveGenerationRow | null>({ member: 'readLiveGenerationRow', sourceId: key.sourceId }, () => brain.readLiveGenerationRow(key));
  return row && { ...row, id: Number(row.id), generation: Number(row.generation), input_size: row.input_size === null ? null : Number(row.input_size) };
};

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

/** Supersedes `liveId`, activates `row` with `items` and deletes the key's held row; resolves the new id. */
export const activateGenerationRows: StoreMember<[key: GenerationRowKey, liveId: number | null, row: GenerationActivationRow,
  items: readonly GenerationLedgerRow[]], number> = async (brain, key, liveId, row, items) => {
  checkGenerationJsonNumbers('activateGenerationRows', 'completeness', row.completeness);
  // Bigint binds in the order the SQL engines send them: the supersede's `id`, then `input_size` and `restore_of`.
  if (liveId !== null) checkPgInteger('int8', liveId);
  if (row.inputSize != null) checkPgInteger('int8', row.inputSize);
  if (row.restoreOf != null) checkPgInteger('int8', row.restoreOf);
  return storeCall({ member: 'activateGenerationRows', sourceId: key.sourceId }, () => brain.activateGenerationRows(key, liveId, row, [...items]));
};

/** The held rows of `key` for the input pinned `pin`. */
export const heldGenerationRowsForInput: StoreMember<[key: GenerationRowKey, pin: string], HeldInputRow[]> = async (brain, key, pin) =>
  storeCall({ member: 'heldGenerationRowsForInput', sourceId: key.sourceId }, () => brain.heldGenerationRowsForInput(key, pin));

/** The held rows of `kind` of every source that name an input pin, from one read of the store. */
export const listHeldGenerationInputRows: StoreMember<[kind: string], HeldGenerationInputRow[]> = async (brain, kind) =>
  storeCall({ member: 'listHeldGenerationInputRows' }, () => brain.listHeldGenerationInputRows(kind));

/** The context of the held row `holdId` of `key`, or null. */
export const readHeldGenerationContext: StoreMember<[key: GenerationRowKey, holdId: string], { held_context: Record<string, unknown> | null } | null> =
  async (brain, key, holdId) =>
    storeCall({ member: 'readHeldGenerationContext', sourceId: key.sourceId }, () => brain.readHeldGenerationContext(key, holdId));

/** The generation number the identical operation made live, or null. */
export const liveGenerationForOperation: StoreMember<[operationId: string], number | null> = async (brain, operationId) =>
  storeCall({ member: 'liveGenerationForOperation' }, () => brain.liveGenerationForOperation(operationId));

/** Counts one terminal failure of the hold `holdId` with `code`; resolves the count and the codes. */
export const countGenerationAttempt: StoreMember<[key: GenerationRowKey, holdId: string, code: string], GenerationAttemptCount> =
  async (brain, key, holdId, code) =>
    storeCall({ member: 'countGenerationAttempt', sourceId: key.sourceId }, () => brain.countGenerationAttempt(key, holdId, code));

/** Deletes the attempt counter of the hold `holdId`. */
export const clearGenerationAttempts: StoreMember<[holdId: string], void> = async (brain, holdId) => {
  await storeCall({ member: 'clearGenerationAttempts' }, () => brain.clearGenerationAttempts(holdId));
};

/** The valve window `windowKey` of the key's source and kind. */
export const readGenerationValve: StoreMember<[key: GenerationRowKey, windowKey: string], GenerationValveRow> = async (brain, key, windowKey) =>
  storeCall({ member: 'readGenerationValve', sourceId: key.sourceId }, () => brain.readGenerationValve(key, windowKey));

/** Adds `retired` retirements to the valve window `windowKey`. */
export const bumpGenerationValve: StoreMember<[key: GenerationRowKey, windowKey: string, retired: number], void> = async (brain, key, windowKey, retired) => {
  await storeCall({ member: 'bumpGenerationValve', sourceId: key.sourceId }, () => brain.bumpGenerationValve(key, windowKey, retired));
};

/** The page purge scrub of `slug` (held fence rows of `fenceKinds`, preimages, proposals and fence blocks). */
export const scrubGenerationPageRows: StoreMember<[sourceId: string, fenceKinds: readonly string[], slug: string], LedgerScrubCounts> =
  async (brain, sourceId, fenceKinds, slug) =>
    storeCall({ member: 'scrubGenerationPageRows', sourceId }, () => brain.scrubGenerationPageRows(sourceId, [...fenceKinds], slug));

/** The fact purge scrub: every preimage, held proposal, held context and fence block that carries a lowercase needle. */
export const scrubGenerationTextRows: StoreMember<[sourceId: string, needles: readonly string[]], LedgerScrubCounts> = async (brain, sourceId, needles) =>
  storeCall({ member: 'scrubGenerationTextRows', sourceId }, () => brain.scrubGenerationTextRows(sourceId, [...needles]));

/** Inserts the pending activation row of `key` unless a row with its id exists. `members` crosses as JSON text. Refuses an id that is not a uuid. */
export const recordGenerationActivation: StoreMember<[key: GenerationRowKey, row: GenerationActivationRecord], void> = async (brain, key, row) => {
  checkActivationId(row.activationId);
  const members = JSON.stringify(row.members.map(member => ({ slug: member.slug, action: member.action, identity: member.identity, before: member.before })));
  await storeCall({ member: 'recordGenerationActivation', sourceId: key.sourceId }, () => brain.recordGenerationActivation(key,
    { activationId: row.activationId, expectedGeneration: row.expectedGeneration, inputPin: row.inputPin, setHash: row.setHash, members }));
};

/** Marks the activation `activationId` activated with the generation it made. */
export const markGenerationActivated: StoreMember<[activationId: string, generationId: number], void> = async (brain, activationId, generationId) => {
  await storeCall({ member: 'markGenerationActivated' }, () => brain.markGenerationActivated(activationId, generationId));
};

/** The activation `activationId` of `sourceId` with its generation's state and `slug`'s pending mark, or null. */
export const readGenerationActivationState: StoreMember<[activationId: string, slug: string, sourceId: string], GenerationActivationState | null> =
  async (brain, activationId, slug, sourceId) =>
    storeCall({ member: 'readGenerationActivationState', sourceId }, () => brain.readGenerationActivationState(activationId, slug, sourceId));

/** Clears `slug`'s pending mark on the generation the activation made. */
export const settleGenerationMember: StoreMember<[activationId: string, slug: string], void> = async (brain, activationId, slug) => {
  await storeCall({ member: 'settleGenerationMember' }, () => brain.settleGenerationMember(activationId, slug));
};

/** The pending items of the live generations of `sourceIds` (one kind when given). */
export const listPendingGenerationMembers: StoreMember<[sourceIds: readonly string[], kind: string | null], PendingGenerationMemberRow[]> =
  async (brain, sourceIds, kind) =>
    storeCall({ member: 'listPendingGenerationMembers' }, () => brain.listPendingGenerationMembers([...sourceIds], kind));

/** The orphan candidates of the pending activations of `sourceIds` (one kind when given). */
export const listGenerationOrphanCandidates: StoreMember<[sourceIds: readonly string[], kind: string | null], GenerationOrphanRow[]> =
  async (brain, sourceIds, kind) =>
    storeCall({ member: 'listGenerationOrphanCandidates' }, () => brain.listGenerationOrphanCandidates([...sourceIds], kind));

/** The incarnation of each known source of `sourceIds`, in id order: one `readSourceIncarnation` per distinct id. */
export const listGenerationSourceIncarnations: StoreMember<[sourceIds: readonly string[]], SourceIncarnationListRow[]> = async (brain, sourceIds) => {
  const rows: SourceIncarnationListRow[] = [];
  for (const id of [...new Set(sourceIds)].sort()) {
    const row = await storeCall<{ incarnation: string } | null>({ member: 'listGenerationSourceIncarnations', sourceId: id }, () => brain.readSourceIncarnation(id));
    if (row) rows.push({ id, incarnation: row.incarnation });
  }
  return rows;
};
