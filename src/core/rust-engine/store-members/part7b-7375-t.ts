/** Part 7b (7.5 takes, versions and receipt reads): the Rust store adapters for the members in engine-members/part7b-7375-t.ts. */
import type { Part7b7375TakesVersionsMembers } from '../../engine-members/part7b-7375-t.ts';
import type { ContentReceiptBinding } from '../../engine-sql/part7b-7375-t.ts';
import { checkPgIntegers } from './pg-integer.ts';
import { lockingReadCheck, refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof Part7b7375TakesVersionsMembers> = Part7b7375TakesVersionsMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listAcceptedTakeRemovals: Member<'listAcceptedTakeRemovals'> = (brain, sourceIds, proposalId) => {
  if (proposalId !== null) checkPgIntegers('int8', proposalId);
  return storeCall({ member: 'listAcceptedTakeRemovals' }, () => brain.listAcceptedTakeRemovals({ sourceIds: [...sourceIds], proposalId }));
};
export const listTakePointers: Member<'listTakePointers'> = (brain, pageId) => {
  checkPgIntegers('int4', pageId);
  return storeCall({ member: 'listTakePointers' }, () => brain.listTakePointers(pageId));
};
export const listTakeSupersedeReceipts: Member<'listTakeSupersedeReceipts'> = (brain, sourceId, pageId, slug) => {
  checkPgIntegers('int4', pageId);
  return storeCall({ member: 'listTakeSupersedeReceipts' }, () => brain.listTakeSupersedeReceipts(sourceId, pageId, slug));
};
export const listTakeSupersessionCandidates: Member<'listTakeSupersessionCandidates'> = (brain, sourceIds) =>
  storeCall({ member: 'listTakeSupersessionCandidates' }, () => brain.listTakeSupersessionCandidates([...sourceIds]));
export const readTakeRowTier: Member<'readTakeRowTier'> = (brain, pageId, rowNum) => {
  checkPgIntegers('int4', pageId, rowNum);
  return storeCall({ member: 'readTakeRowTier' }, () => brain.readTakeRowTier(pageId, rowNum));
};

export const readArchivedVersionBody: Member<'readArchivedVersionBody'> = (brain, pageId, receiptId) => {
  checkPgIntegers('int4', pageId);
  return storeCall({ member: 'readArchivedVersionBody' }, () => brain.readArchivedVersionBody({ pageId, receiptId }));
};
export const readVersionContent: Member<'readVersionContent'> = (brain, versionId, pageId) => {
  checkPgIntegers('int4', versionId, pageId);
  return storeCall({ member: 'readVersionContent' }, () => brain.readVersionContent({ versionId, pageId }));
};

/**
 * The store serializes its writes (a transaction holds the one writer), so the row needs no lock: the read is `getConfig`, inside the caller's
 * transaction. A read-only transaction still refuses it, as Postgres refuses SELECT FOR UPDATE (lockingReadCheck).
 */
export const readConfigForUpdate: Member<'readConfigForUpdate'> = async (brain, key) => {
  await lockingReadCheck(brain, 'readConfigForUpdate', [key], 'SELECT FOR UPDATE');
  return storeCall({ member: 'readConfigForUpdate' }, () => brain.getConfig(key));
};

/**
 * The statement's six-table join over what the store keeps: the source and its incarnation, the brain id, the receipt's config row, the source's
 * binding to that incarnation, the worktree's owner host and manifest, and the owner host's binding path. Any missing piece is no row, as in the join.
 * The store reads every piece under one snapshot.
 */
export const readContentReceiptBinding: Member<'readContentReceiptBinding'> = (brain, sourceId) =>
  storeCall({ member: 'readContentReceiptBinding', sourceId }, () => brain.readContentReceiptBinding(sourceId)) as Promise<ContentReceiptBinding | null>;
