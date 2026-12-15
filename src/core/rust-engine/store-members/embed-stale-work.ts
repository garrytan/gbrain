/**
 * The `gbrain embed --stale` reads and writes (src/core/engine-sql/embed-stale-work.ts) on the Rust engine
 * (rust/crates/gbrain-store/src/embeddings/stale_work.rs, rust/docs/store/embed-stale-work.md), served from the store: the
 * signature-drift probe, the unembedded chunk indexes, the backfill character sum, the archived-source work count, the
 * pending-projection count and lists, and the segmented-body probe.
 *
 * The store keeps one vector column, `embedding`: a member asked about another column refuses
 * `engine_capability_missing` here, before the store call. The Postgres statement bound is not a store concept; the
 * members take no read options.
 */
import type { BrainEngine } from '../../engine.ts';
import type { CRMode } from '../../types.ts';
import type { EmbedPendingScope } from '../../engine-sql/embedding-readiness-reads.ts';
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

/** The pending-projection scope as the store reads it (every field present; `stale.column` checked first). */
function storeScope(member: string, scope: EmbedPendingScope) {
  if (scope.stale) storeColumn(member, scope.stale.column);
  return {
    sourceId: scope.sourceId ?? null,
    existingChunksOnly: scope.existingChunksOnly ?? false,
    activeSourcesOnly: scope.activeSourcesOnly ?? false,
    stale: scope.stale ? { column: scope.stale.column, signature: scope.stale.signature ?? null, includeNullSignature: scope.stale.includeNullSignature ?? false } : null,
  };
}

export const countArchivedEmbeddingWork: Member<'countArchivedEmbeddingWork'> = async (brain, opts) => {
  storeColumn('countArchivedEmbeddingWork', opts.column);
  const options = { sourceId: opts.sourceId ?? null, signature: opts.signature ?? null, includeNullSignature: opts.includeNullSignature ?? false,
    includeUnsealed: opts.includeUnsealed ?? false, column: opts.column };
  return Number(await storeCall({ member: 'countArchivedEmbeddingWork' }, () => brain.countArchivedEmbeddingWork(options)));
};

export const countEmbedPendingProjections: Member<'countEmbedPendingProjections'> = async (brain, scope) => {
  const store = storeScope('countEmbedPendingProjections', scope);
  return Number(await storeCall({ member: 'countEmbedPendingProjections' }, () => brain.countEmbedPendingProjections(store)));
};

export const listEmbedPendingProjections: Member<'listEmbedPendingProjections'> = async (brain, scope, limit) => {
  const store = storeScope('listEmbedPendingProjections', scope);
  return await storeCall({ member: 'listEmbedPendingProjections' }, () => brain.listEmbedPendingProjections(store, limit)) as Array<{ source_id: string; slug: string; page_kind: string }>;
};

export const listEmbedProjectionRepairPages: Member<'listEmbedProjectionRepairPages'> = async (brain, scope, afterPageId, limit) => {
  const store = storeScope('listEmbedProjectionRepairPages', scope);
  const rows = await storeCall({ member: 'listEmbedProjectionRepairPages' }, () => brain.listEmbedProjectionRepairPages(store, afterPageId, limit)) as Array<{ id: number | string; slug: string; source_id: string }>;
  return rows.map((row) => ({ slug: row.slug, source_id: row.source_id, id: Number(row.id) }));
};

export const readPageIsSegmented: Member<'readPageIsSegmented'> = async (brain, pageId) =>
  (await storeCall({ member: 'readPageIsSegmented' }, () => brain.readPageIsSegmented(pageId))) === true;
