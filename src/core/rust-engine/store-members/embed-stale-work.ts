/**
 * The `gbrain embed --stale` reads and writes (src/core/engine-sql/embed-stale-work.ts) on the Rust engine
 * (rust/crates/gbrain-store/src/embeddings/stale_work.rs, rust/docs/store/embed-stale-work.md), served from the store: the
 * signature-drift probe, the unembedded chunk indexes and the backfill character sum.
 *
 * The store keeps one vector column, `embedding`: a member asked about another column refuses
 * `engine_capability_missing` here, before the store call. The Postgres statement bound is not a store concept; the
 * members take no read options.
 */
import type { BrainEngine } from '../../engine.ts';
import type { CRMode } from '../../types.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

function storeColumn(member: string, column: string | null | undefined): void {
  if (column != null && column !== 'embedding') refuseMember(member, `column ${column}`);
}

export const hasEmbeddingSignatureDrift: Member<'hasEmbeddingSignatureDrift'> = async (brain, opts) => {
  storeColumn('hasEmbeddingSignatureDrift', opts.column);
  return (await storeCall({ member: 'hasEmbeddingSignatureDrift' }, () => brain.hasEmbeddingSignatureDrift({ ...opts }))) === true;
};

export const listUnembeddedChunkIndexes: Member<'listUnembeddedChunkIndexes'> = async (brain, slug, sourceId, column) => {
  storeColumn('listUnembeddedChunkIndexes', column);
  return ((await storeCall({ member: 'listUnembeddedChunkIndexes', slug }, () => brain.listUnembeddedChunkIndexes(slug, sourceId))) as Array<number | string>).map(Number);
};

export const sumEmbedBackfillChars: Member<'sumEmbedBackfillChars'> = async (brain, sourceId, all) => {
  const row = await storeCall({ member: 'sumEmbedBackfillChars' }, () => brain.sumEmbedBackfillChars(sourceId ?? undefined, all)) as { chunk_chars: number | string; chunks: number | string; chunkless_chars: number | string; chunkless_pages: number | string; wrapper_pages: Array<{ title: string | null; mode: CRMode; wrappable: number | string }> };
  return {
    chunk_chars: Number(row.chunk_chars),
    chunks: Number(row.chunks),
    chunkless_chars: Number(row.chunkless_chars),
    chunkless_pages: Number(row.chunkless_pages),
    wrapper_pages: row.wrapper_pages.map((r) => ({ title: r.title, mode: r.mode, wrappable: Number(r.wrappable) })),
  };
};
