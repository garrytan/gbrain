/**
 * The projection rebuild's chunk-proof members (src/core/engine-sql/projection-rebuild.ts), served from
 * rust/crates/gbrain-store/src/persistence/projection_rebuild.rs: the recorded embedding input hash of each chunk
 * and the two writes the contextual-mode proof makes (page-state/contextual-proof.ts). Each member sends the arguments
 * of its BrainEngine member.
 *
 * The safe-chunk re-seal's keep plan, stamp, queue-row delete and pending count (page-state/projections.ts) too. The store keeps
 * one vector column, `embedding`, so a member that names a column refuses any other. The chunker version stamp is
 * setChunkerVersion's write: the same page row (source and slug) and value.
 */
import type { BrainEngine } from '../../engine.ts';
import type { KeepColumn } from '../../engine-sql/projection-rebuild.ts';
import { refuseMember, storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

function keepColumn(member: string, column: KeepColumn): { dimensions: number } {
  if (column.name !== 'embedding') refuseMember(member, `column ${column.name}; the store keeps embedding only`);
  return { dimensions: column.dimensions };
}

export const readChunkInputHashes: Member<'readChunkInputHashes'> = (brain, pageId) =>
  storeCall({ member: 'readChunkInputHashes' }, () => brain.readChunkInputHashes(pageId));

export const clearChunkEmbeddingsByIds: Member<'clearChunkEmbeddingsByIds'> = async (brain, pageId, column, ids) => {
  keepColumn('clearChunkEmbeddingsByIds', column);
  await storeCall({ member: 'clearChunkEmbeddingsByIds' }, () => brain.clearChunkEmbeddingsByIds(pageId, [...ids]));
};

export const writeChunkInputHashes: Member<'writeChunkInputHashes'> = async (brain, pageId, ids, hashes) => {
  await storeCall({ member: 'writeChunkInputHashes' }, () => brain.writeChunkInputHashes(pageId, [...ids], [...hashes]));
};

export const readChunkKeepState: Member<'readChunkKeepState'> = (brain, pageId, model, column) =>
  storeCall({ member: 'readChunkKeepState' }, () => brain.readChunkKeepState(pageId, model, keepColumn('readChunkKeepState', column).dimensions));
export const clearUnkeptChunkVectors: Member<'clearUnkeptChunkVectors'> = async (brain, pageId, model, column, ids) => { const { dimensions } = keepColumn('clearUnkeptChunkVectors', column);
  await storeCall({ member: 'clearUnkeptChunkVectors' }, () => brain.clearUnkeptChunkVectors(pageId, model, dimensions, [...ids])); };
export const countPendingTextChunks: Member<'countPendingTextChunks'> = (brain, pageId, column) => { keepColumn('countPendingTextChunks', column);
  return storeCall({ member: 'countPendingTextChunks' }, () => brain.countPendingTextChunks(pageId)) as ReturnType<Member<'countPendingTextChunks'>>; };
export const setProjectionChunkerVersion: Member<'setProjectionChunkerVersion'> = async (brain, sourceId, slug, version) => {
  await storeCall({ member: 'setProjectionChunkerVersion', sourceId, slug }, () => brain.setChunkerVersion(slug, String(version), sourceId)); };
export const deleteProjectionJob: Member<'deleteProjectionJob'> = async (brain, job) => { await storeCall({ member: 'deleteProjectionJob', slug: job.slug }, () => brain.deleteProjectionJob(job)); };
