import type {BrainEngine} from '../../engine.ts';
import {withoutCallerAccess} from '../../search/private-visibility.ts';
import {storeCall,type StoreMember} from './common.ts';
import {refuseUnmodelledLineage,storeFloorPolicy} from './private-provenance.ts';
type Member<K extends keyof BrainEngine>=BrainEngine[K] extends (...args:infer A)=>Promise<infer R>?StoreMember<A,R>:never;
export const listQuotedTakeRows: Member<'listQuotedTakeRows'> = async (brain, pageId, rowNums) => {
  const rows: Array<{ row_num: number; claim: string }> = await storeCall({ member: 'listQuotedTakeRows' }, () => brain.listQuotedTakeRows(pageId, [...rowNums]));
  return rows.map(r => ({ row_num: Number(r.row_num), claim: r.claim }));
};

const nums=(rows:unknown[]):number[]=>rows.map(Number);
export const listPageFenceFactCells: Member<'listPageFenceFactCells'> = async (brain, sourceId, slug) => {
  const rows: Array<{ row_num: number; fact: string; visibility: string }> = await storeCall({ member: 'listPageFenceFactCells', slug, sourceId },
    () => brain.listPageFenceFactCells(sourceId, slug));
  return rows.map(r => ({ row_num: Number(r.row_num), fact: r.fact, visibility: r.visibility }));
};

export const hasPositionedPageFacts: Member<'hasPositionedPageFacts'> = (brain, sourceId, slug) =>
  storeCall({ member: 'hasPositionedPageFacts', slug, sourceId }, () => brain.hasPositionedPageFacts(sourceId, slug));

export const hasFenceAbsentHold: Member<'hasFenceAbsentHold'> = (brain, sourceId, kind, ownerKey) =>
  storeCall({ member: 'hasFenceAbsentHold', sourceId }, () => brain.hasFenceAbsentHold({ sourceId, kind, ownerKey }));

export const listPageTakeRowNums: Member<'listPageTakeRowNums'> = async (brain, pageId) =>
  nums(await storeCall({ member: 'listPageTakeRowNums' }, () => brain.listPageTakeRowNums(pageId)));

const tierRow = (row: { id: number; trust_tier: string } | null) => row && { id: Number(row.id), trust_tier: row.trust_tier };

export const listOccupiedFenceRowNums: Member<'listOccupiedFenceRowNums'> = async (brain, sourceId, slug) =>
  nums(await storeCall({ member: 'listOccupiedFenceRowNums', slug, sourceId }, () => brain.listOccupiedFenceRowNums(sourceId, slug)));

export const listTrustedPrivateCopies: Member<'listTrustedPrivateCopies'> = async (brain, sourceId, slug, restated) => {
  const policy = withoutCallerAccess(() => storeFloorPolicy('listTrustedPrivateCopies'));
  await refuseUnmodelledLineage(brain, 'listTrustedPrivateCopies', policy);
  const rows: Array<{ row_num: number; id: number; visibility: string; trust_tier: string }> = await storeCall({ member: 'listTrustedPrivateCopies', slug, sourceId },
    () => brain.listTrustedPrivateCopies(sourceId, slug, JSON.stringify(restated.map(r => ({ row_num: r.row_num, fact: r.fact, entity: r.entity ?? null }))), policy));
  return rows.map(r => ({ row_num: Number(r.row_num), id: Number(r.id), visibility: r.visibility, trust_tier: r.trust_tier }));
};

export const readLiveFenceFactAt: Member<'readLiveFenceFactAt'> = async (brain, sourceId, slug, rowNum) =>
  tierRow(await storeCall({ member: 'readLiveFenceFactAt', slug, sourceId }, () => brain.readLiveFenceFactAt(sourceId, slug, rowNum)));

export const listFactsAboveWriter: Member<'listFactsAboveWriter'> = async (brain, sourceId, slug) => {
  const rows: Array<{ id: number; trust_tier: string }> = await storeCall({ member: 'listFactsAboveWriter', slug, sourceId }, () => brain.listFactsAboveWriter(sourceId, slug));
  return rows.map(r => ({ id: Number(r.id), trust_tier: r.trust_tier }));
};

export const expireFenceFacts: Member<'expireFenceFacts'> = async (brain, sourceId, slug, incoming, ids) => {
  await storeCall({ member: 'expireFenceFacts', slug, sourceId }, () => brain.expireFenceFacts(sourceId, slug, incoming, [...ids]));
};

export const refreshFenceFactFields: Member<'refreshFenceFactFields'> = async (brain, sourceId, slug, fieldRows) => {
  await storeCall({ member: 'refreshFenceFactFields', slug, sourceId }, () => brain.refreshFenceFactFields(sourceId, slug, fieldRows));
};

export const detachFenceFactRows: Member<'detachFenceFactRows'> = async (brain, ids) => {
  await storeCall({ member: 'detachFenceFactRows' }, () => brain.detachFenceFactRows([...ids]));
};

export const moveGuardedFenceRows: Member<'moveGuardedFenceRows'> = async (brain, moves) => {
  await storeCall({ member: 'moveGuardedFenceRows' }, () => brain.moveGuardedFenceRows(JSON.stringify(moves)));
};

export const clearChangedTakeResolutions: Member<'clearChangedTakeResolutions'> = async (brain, pageId, claims) => {
  await storeCall({ member: 'clearChangedTakeResolutions' }, () => brain.clearChangedTakeResolutions(pageId, claims));
};

export const writeFenceTakeResolutions: Member<'writeFenceTakeResolutions'> = async (brain, pageId, resolutions) => {
  await storeCall({ member: 'writeFenceTakeResolutions' }, () => brain.writeFenceTakeResolutions(pageId, resolutions));
};
