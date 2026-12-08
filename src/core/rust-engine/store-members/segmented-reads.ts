import type {SegmentedLivePageRow,SegmentedRechunkPageRow,SegmentedRewritePageRow,SegmentedStaleRowsOpts,SegmentedStaleRowRow,LiveEmbedSegmentRow,SegmentChunkRowRow} from '../../engine-sql/segmented-writes.ts';
import {refuseMember,storeCall,type StoreMember} from './common.ts';
export const readSegmentedLivePage: StoreMember<[pageId: number], SegmentedLivePageRow | null> = (brain, pageId) =>
  storeCall({ member: 'readSegmentedLivePage' }, () => brain.readSegmentedLivePage(pageId));

function storeColumn(member: string, column: string): void {
  if (column !== 'embedding') refuseMember(member, `column ${column}`);
}

export const readSegmentedRechunkPage: StoreMember<[pageId: number], SegmentedRechunkPageRow | null> = (brain, pageId) =>
  storeCall({ member: 'readSegmentedRechunkPage' }, () => brain.readSegmentedRechunkPage(pageId));

export const readSegmentedRewritePage: StoreMember<[pageId: number], SegmentedRewritePageRow | null> = (brain, pageId) =>
  storeCall({ member: 'readSegmentedRewritePage' }, () => brain.readSegmentedRewritePage(pageId));

export const hasLiveSegmentedPage: StoreMember<[sourceId: string, slug: string], boolean> = (brain, sourceId, slug) =>
  storeCall({ member: 'hasLiveSegmentedPage', sourceId, slug }, () => brain.hasLiveSegmentedPage(sourceId, slug));

export const countSegmentedEmbedRows: StoreMember<[pageId: number, column: string], { total: number; stale: number }> = async (brain, pageId, column) => {
  storeColumn('countSegmentedEmbedRows', column);
  return storeCall({ member: 'countSegmentedEmbedRows' }, () => brain.countSegmentedEmbedRows(pageId));
};

export const listSegmentedStaleRows: StoreMember<[pageId: number, column: string, opts: SegmentedStaleRowsOpts], SegmentedStaleRowRow[]> =
  async (brain, pageId, column, opts) => {
    storeColumn('listSegmentedStaleRows', column);
    return storeCall({ member: 'listSegmentedStaleRows' }, () => brain.listSegmentedStaleRows(pageId, {
      beforeChunkIndex: opts.beforeChunkIndex, limit: opts.limit, includeEmbedded: opts.includeEmbedded ?? false,
      ...(opts.occurrenceIds ? { occurrenceIds: [...opts.occurrenceIds] } : {}),
    }));
  };

export const readSegmentChunkInputHashes: StoreMember<[pageId: number, chunkIndexes: readonly number[]], Array<{ chunk_index: number; embedding_input_hash: string | null }>> =
  (brain, pageId, chunkIndexes) =>
    storeCall({ member: 'readSegmentChunkInputHashes' }, () => brain.readSegmentChunkInputHashes(pageId, [...chunkIndexes]));

export const listLiveEmbedSegments: StoreMember<[pageId: number], LiveEmbedSegmentRow[]> = async (brain, pageId) => {
  const rows: Array<{ occurrence_id: number; sha256: string; entry_state: unknown }> =
    await storeCall({ member: 'listLiveEmbedSegments' }, () => brain.listLiveEmbedSegments(pageId));
  return rows.map(row => ({ occurrence_id: row.occurrence_id, sha256: new Uint8Array(Buffer.from(row.sha256, 'hex')), entry_state: row.entry_state }));
};

export const listSegmentChunkRows: StoreMember<[pageId: number, occurrenceId: number], SegmentChunkRowRow[]> = (brain, pageId, occurrenceId) =>
  storeCall({ member: 'listSegmentChunkRows' }, () => brain.listSegmentChunkRows(pageId, occurrenceId));
