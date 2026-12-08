import type {BrainEngine} from '../../engine.ts';
import {storeCall,type StoreMember} from './common.ts';
type Member<K extends keyof BrainEngine>=BrainEngine[K] extends (...args:infer A)=>Promise<infer R>?StoreMember<A,R>:never;
export const listQuotedTakeRows: Member<'listQuotedTakeRows'> = async (brain, pageId, rowNums) => {
  const rows: Array<{ row_num: number; claim: string }> = await storeCall({ member: 'listQuotedTakeRows' }, () => brain.listQuotedTakeRows(pageId, [...rowNums]));
  return rows.map(r => ({ row_num: Number(r.row_num), claim: r.claim }));
};
