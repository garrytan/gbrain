import type {BrainEngine} from '../../engine.ts';
import {storeCall,type StoreMember} from './common.ts';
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
