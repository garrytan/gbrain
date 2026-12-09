import {refuseMember,storeCall,type StoreMember} from './common.ts';
function storeColumn(member: string, column: string): void {
  if (column !== 'embedding') refuseMember(member, `column ${column}`);
}

export const listVectorlessChunkIndexes: StoreMember<[pageId: number, column: string], number[]> = async (brain, pageId, column) => {
  storeColumn('listVectorlessChunkIndexes', column);
  return storeCall({ member: 'listVectorlessChunkIndexes' }, () => brain.listVectorlessChunkIndexes(pageId));
};
