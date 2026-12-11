/**
 * The projection rebuild's chunk-proof members (src/core/engine-sql/projection-rebuild.ts), served from
 * rust/crates/gbrain-store/src/persistence/projection_rebuild.rs: the recorded embedding input hash of each chunk
 * and the two writes the contextual-mode proof makes (page-state/contextual-proof.ts). Each member sends the arguments
 * of its BrainEngine member.
 *
 * The store keeps one vector column, `embedding`, so the clear refuses any other column.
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
