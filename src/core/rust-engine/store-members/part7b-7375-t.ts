/** Part 7b (7.5 takes, versions and receipt reads): the Rust store adapters for the members in engine-members/part7b-7375-t.ts. */
import type { Part7b7375TakesVersionsMembers } from '../../engine-members/part7b-7375-t.ts';
import type { ContentReceiptBinding } from '../../engine-sql/part7b-7375-t.ts';
import { readPersistenceBrainId } from './persistence-identity.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof Part7b7375TakesVersionsMembers> = Part7b7375TakesVersionsMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const INT4_MAX = 2147483647;
/** The SQL arms bind these to INTEGER columns and refuse a value past int4; napi would truncate a row number and read a page id as i64. */
function int4(member: string, ...values: number[]): void {
  if (!values.every(v => Number.isSafeInteger(v) && v >= -INT4_MAX - 1 && v <= INT4_MAX)) refuseMember(member, 'an id or row number that is not a 32-bit integer');
}

export const listAcceptedTakeRemovals: Member<'listAcceptedTakeRemovals'> = (brain, sourceIds, proposalId) => {
  if (proposalId !== null && !Number.isSafeInteger(proposalId)) refuseMember('listAcceptedTakeRemovals', 'a proposal id that is not an integer');
  return storeCall({ member: 'listAcceptedTakeRemovals' }, () => brain.listAcceptedTakeRemovals({ sourceIds: [...sourceIds], proposalId }));
};
export const listTakePointers: Member<'listTakePointers'> = (brain, pageId) => {
  int4('listTakePointers', pageId);
  return storeCall({ member: 'listTakePointers' }, () => brain.listTakePointers(pageId));
};
export const listTakeSupersedeReceipts: Member<'listTakeSupersedeReceipts'> = (brain, sourceId, pageId, slug) => {
  int4('listTakeSupersedeReceipts', pageId);
  return storeCall({ member: 'listTakeSupersedeReceipts' }, () => brain.listTakeSupersedeReceipts(sourceId, pageId, slug));
};
export const listTakeSupersessionCandidates: Member<'listTakeSupersessionCandidates'> = (brain, sourceIds) =>
  storeCall({ member: 'listTakeSupersessionCandidates' }, () => brain.listTakeSupersessionCandidates([...sourceIds]));
export const readTakeRowTier: Member<'readTakeRowTier'> = (brain, pageId, rowNum) => {
  int4('readTakeRowTier', pageId, rowNum);
  return storeCall({ member: 'readTakeRowTier' }, () => brain.readTakeRowTier(pageId, rowNum));
};

export const readArchivedVersionBody: Member<'readArchivedVersionBody'> = (brain, pageId, receiptId) => {
  int4('readArchivedVersionBody', pageId);
  return storeCall({ member: 'readArchivedVersionBody' }, () => brain.readArchivedVersionBody({ pageId, receiptId }));
};
export const readVersionContent: Member<'readVersionContent'> = (brain, versionId, pageId) => {
  int4('readVersionContent', versionId, pageId);
  return storeCall({ member: 'readVersionContent' }, () => brain.readVersionContent({ versionId, pageId }));
};
export const listRetainedVersionBodies: Member<'listRetainedVersionBodies'> = async (brain, pageId, limit) => {
  int4('listRetainedVersionBodies', pageId);
  if (!Number.isSafeInteger(limit) || limit < 0) refuseMember('listRetainedVersionBodies', 'a limit that is not a non-negative integer');
  const rows: Array<{ id: number | string; compiled_truth: string }> = await storeCall({ member: 'listRetainedVersionBodies' }, () => brain.listRetainedVersionBodies({ pageId, limit }));
  return rows.map(row => ({ id: Number(row.id), compiled_truth: row.compiled_truth }));
};

/** The store serializes its writes (a transaction holds the one writer), so the row needs no lock: the read is `getConfig`, inside the caller's transaction. */
export const readConfigForUpdate: Member<'readConfigForUpdate'> = (brain, key) =>
  storeCall({ member: 'readConfigForUpdate' }, () => brain.getConfig(key));

/**
 * The statement's six-table join over what the store keeps: the source and its incarnation, the brain id, the receipt's config row, the source's
 * binding to that incarnation, the worktree's owner host and manifest, and the owner host's binding path. Any missing piece is no row, as in the join.
 */
export const readContentReceiptBinding: Member<'readContentReceiptBinding'> = async (brain, sourceId) => {
  const member = 'readContentReceiptBinding';
  const source: { incarnation: string } | null = await storeCall({ member, sourceId }, () => brain.readSourceState(sourceId));
  const brainId = source ? await readPersistenceBrainId(brain) : null;
  if (!source || brainId === null) return null;
  const incarnation = String(source.incarnation).toLowerCase();
  const key = `shared_skills.content.v1.${sourceId}.${incarnation}`;
  const value: string | null = await storeCall({ member, sourceId }, () => brain.getConfig(key));
  const binding: { source_incarnation: string; worktree_id: string; relative_path: string; owner_host_id: string | null } | null =
    value === null ? null : await storeCall({ member, sourceId }, () => brain.getWorktreeBinding(sourceId, null));
  if (!binding || binding.owner_host_id === null || String(binding.source_incarnation).toLowerCase() !== incarnation) return null;
  const host: { local_path: string } | null = await storeCall({ member, sourceId }, () => brain.readHostBinding(binding.worktree_id, binding.owner_host_id));
  if (!host) return null;
  const manifest: ContentReceiptBinding['manifest'] = await storeCall({ member, sourceId }, () => brain.readWorktreeManifest(binding.worktree_id));
  return { incarnation, brain_id: brainId, key, value: value!, owner_host_id: binding.owner_host_id, manifest: manifest ?? null, worktree_root: host.local_path, relative_path: binding.relative_path };
};
