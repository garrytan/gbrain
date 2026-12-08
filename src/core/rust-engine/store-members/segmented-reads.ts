import type {ResolvedColumn} from '../../types.ts';
import type {SegmentedVectorInstall} from '../../engine-sql/segmented-writes.ts';
import type {RustEngine} from '../../rust-engine.ts';
import type {StoreBrain} from '../store.ts';
import { withDates } from '../store-codec.ts';
import {applyTransactionSettings} from './transactions.ts';
import type {SegmentedLivePageRow,SegmentedRechunkPageRow,SegmentedRewritePageRow,SegmentedStaleRowsOpts,SegmentedStaleRowRow,LiveEmbedSegmentRow,SegmentChunkRowRow} from '../../engine-sql/segmented-writes.ts';
import {refuseMember,storeCall,type StoreMember} from './common.ts';
export const readSegmentedLivePage: StoreMember<[pageId: number], SegmentedLivePageRow | null> = (brain, pageId) =>
  storeCall({ member: 'readSegmentedLivePage' }, () => brain.readSegmentedLivePage(pageId));

function storeColumn(member: string, column: string): void {
  if (column !== 'embedding') refuseMember(member, `column ${column}`);
}

export const readSegmentedRechunkPage: StoreMember<[pageId: number], SegmentedRechunkPageRow | null> = async (brain, pageId) => {
  const row = await storeCall({ member: 'readSegmentedRechunkPage' }, () => brain.readSegmentedRechunkPage(pageId)) as SegmentedRechunkPageRow | null;
  return row === null ? null : withDates(row, ['deleted_at']);
};

export const readSegmentedRewritePage: StoreMember<[pageId: number], SegmentedRewritePageRow | null> = async (brain, pageId) => {
  const row = await storeCall({ member: 'readSegmentedRewritePage' }, () => brain.readSegmentedRewritePage(pageId)) as SegmentedRewritePageRow | null;
  return row === null ? null : withDates(row, ['deleted_at']);
};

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

const MATERIALIZING_REVISION = 'gbrain.materializing_revision';

export const restorePageUpdatedAt: StoreMember<[pageId: number, updatedUs: string], void> = async (brain, pageId, updatedUs) => {
  await storeCall({ member: 'restorePageUpdatedAt' }, () => brain.restorePageUpdatedAt(pageId, updatedUs));
};

export const restorePageDeletedAt: StoreMember<[pageId: number, deletedAt: string], void> = async (brain, pageId, deletedAt) => {
  await storeCall({ member: 'restorePageDeletedAt' }, () => brain.restorePageDeletedAt(pageId, String(deletedAt)));
};

export const splitManifestGeneration: StoreMember<[pageId: number, generation: number, stagingId: string], void> =
  async (brain, pageId, generation, stagingId) => {
    await storeCall({ member: 'splitManifestGeneration' }, () => brain.splitManifestGeneration(pageId, generation, stagingId));
  };

export const setSegmentedVersionHash: StoreMember<[pageId: number, generation: number, contentHash: string, bodyBytes: number], void> =
  async (brain, pageId, generation, contentHash, bodyBytes) => {
    await storeCall({ member: 'setSegmentedVersionHash' }, () => brain.setSegmentedVersionHash(pageId, generation, contentHash, bodyBytes));
  };

export const setMaterializingRevision = async function setMaterializingRevision(this: RustEngine, brain: StoreBrain, revision: string): Promise<void> {
  await applyTransactionSettings.call(this, brain, [MATERIALIZING_REVISION], [revision]);
};

export const installSegmentedVectors: StoreMember<[pageId: number, column: ResolvedColumn, model: string | null, vectors: readonly SegmentedVectorInstall[]], number> =
  async (brain, pageId, column, model, vectors) => {
    storeColumn('installSegmentedVectors', column.name);
    if (vectors.length === 0) return 0;
    const updates = vectors.map(v => ({ chunk_index: v.chunk_index, chunk_text: v.chunk_text, vector: Array.from(v.vector), hash: v.hash, expected: v.expected }));
    return storeCall({ member: 'installSegmentedVectors' }, () => brain.installSegmentedVectors(pageId, model ?? undefined, updates));
  };
