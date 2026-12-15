/**
 * Chunk reads beyond the core chunks members: one page of a page's chunks (BrainEngine getChunkPage), batched chunk
 * windows for evidence delivery (getChunkWindows, which serves the caller's page policy under excludePrivate and the
 * safe-chunk fence; a member reading with lineage refuses) and the pages with a body but no chunks
 * (countChunklessPagesWithContent, listChunklessPagesWithContent), the import's keep-set delete (deleteChunksExcept) and a fact
 * withdrawal's chunk scan and chunk delete (listWithdrawalChunks, deleteChunksForPages).
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves (see tags.ts):
 * index.ts spreads the whole module into STORE_MEMBERS, so every export is served. Row decoders and other helpers stay
 * unexported.
 */
import { mapChunkWindowRows, type ChunkWindowOpts, type ChunkWindowPage, type ChunkWindowRequest } from '../../search/chunk-windows.ts';
import type { Chunk, ChunklessPageRow, PageReadScope } from '../../types.ts';
import type { SegmentRegionHit, SegmentRegionRow } from '../../engine-sql/segmented-regions.ts';
import type { FrozenHitKey, FrozenHitRow } from '../../engine-sql/chunk-reads.ts';
import type { WithdrawalChunkKey, WithdrawalChunkRow } from '../../engine-sql/withdrawal-discovery.ts';
import { requiresSafeChunks } from '../../search/safe-chunks.ts';
import { TrustFloorError } from '../../engine-errors.ts';
import { refuseUnmodelledLineage, storePagePolicy, type StorePrivacyPolicy } from './private-provenance.ts';
import type { PageChunkCounts, WindowChunkRow } from '../../engine-sql/page-window-chunks.ts';
import { toChunk } from '../store-codec.ts';
import { namedSourceIds, refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';

// The SQL engines never read these PageReadScope keys in these statements, so the store ignores them too.
// `excludePrivate` (a privacy filter) and `requireSafeChunks` (the chunker-version fence) are not here: getChunkPage
// refuses them when true; getChunkWindows serves both (the page policy with caller readers, and the fence).
const UNREAD_SCOPE = ['minTrust', 'suppressFlagged'] as const;
const INT32_MAX = 2 ** 31 - 1;

/** Ids the SQL engines cast to `int[]`: an id that is not an int4 is refused rather than guessed at. */
function int32Ids(member: string, ids: readonly number[]): number[] {
  for (const id of ids) {
    if (!Number.isInteger(id) || Math.abs(id) > INT32_MAX) refuseMember(member, 'an id that is not a 32-bit integer');
  }
  return [...ids];
}

type ChunkPage = { chunks: Chunk[]; total_chunks: number; max_chunk_index: number | null };

export const getChunkPage: StoreMember<[slug: string, opts: PageReadScope & { fromIndex: number; limit: number }], ChunkPage> =
  async (brain, slug, opts) => {
    const { sourceIds, sourceId, fromIndex, limit } = takeOptions('getChunkPage', opts, ['sourceId', 'sourceIds', 'fromIndex', 'limit'], UNREAD_SCOPE) as
      { sourceId?: unknown; sourceIds?: unknown[]; fromIndex?: number; limit?: number };
    // The scope resolves as getChunks resolves it: `sourceIds` when not empty, else `sourceId` (default `default`). A
    // scope that names no source matches nothing, and a read over several sources is refused (the chunk order ties).
    const requested = sourceIds?.length ? sourceIds : [sourceId ?? 'default'];
    const named = namedSourceIds(requested);
    if (named.length === 0) return { chunks: [], total_chunks: 0, max_chunk_index: null };
    if (named.length > 1) refuseMember('getChunkPage', 'a read over several sources');
    const options = { sourceId: named[0]!, fromIndex, limit };
    const page: ChunkPage = await storeCall({ member: 'getChunkPage', slug }, () => brain.getChunkPage(slug, options));
    return { chunks: page.chunks.map((row) => toChunk(row)), total_chunks: page.total_chunks, max_chunk_index: page.max_chunk_index };
  };

export const getChunkWindows: StoreMember<[requests: ChunkWindowRequest[], opts: ChunkWindowOpts], ChunkWindowPage[]> =
  async (brain, requests, opts) => {
    // The SQL engines answer an empty request list before they read any option.
    if (requests.length === 0) return [];
    const options = takeOptions('getChunkWindows', opts,
      ['sourceId', 'sourceIds', 'chunkSources', 'maxRows', 'excludePrivate', 'requireSafeChunks'], UNREAD_SCOPE);
    // The SQL engines bind every request field into an int[]; a value that is not an integer is not guessed at.
    for (const r of requests) {
      if (![r.page_id, r.from_index, r.to_index, r.priority].every(Number.isSafeInteger)) refuseMember('getChunkWindows', 'a request field that is not an integer');
    }
    const maxRows = Math.max(0, Math.floor(opts.maxRows));
    if (!Number.isSafeInteger(maxRows)) refuseMember('getChunkWindows', 'a maxRows that is not a finite number');
    const wire = requests.map((r) => ({ page_id: r.page_id, from_index: r.from_index, to_index: r.to_index, priority: r.priority }));
    const excludePrivate = await storePagePolicy(brain, 'getChunkWindows', options.excludePrivate, { callerReaders: true });
    await refuseUnmodelledLineage(brain, 'getChunkWindows', excludePrivate as StorePrivacyPolicy | undefined);
    const rows: Record<string, unknown>[] =
      await storeCall({ member: 'getChunkWindows' }, () => brain.getChunkWindows(wire, {
        ...options, maxRows, excludePrivate: excludePrivate ?? null, requireSafeChunks: requiresSafeChunks(opts),
      }));
    return mapChunkWindowRows(rows, maxRows);
  };

export const readSegmentRegions: StoreMember<[hits: readonly SegmentRegionHit[]], SegmentRegionRow[]> = async (brain, hits) => {
  if (hits.length === 0) return [];
  const wire = hits.map(hit => ({ chunkId: hit.chunk_id }));
  const rows: SegmentRegionRow[] = await storeCall({ member: 'readSegmentRegions' }, () => brain.readSegmentRegions(wire));
  return rows.map(row => ({ chunk_id: Number(row.chunk_id), byte_start: Number(row.byte_start) }));
};

export const resolveFrozenHits: StoreMember<[hits: FrozenHitKey[], scope: PageReadScope], FrozenHitRow[]> = async (brain, hits, scope) => {
  if (hits.length === 0) return [];
  const options = takeOptions('resolveFrozenHits', scope,
    ['sourceId', 'sourceIds', 'excludePrivate', 'requireSafeChunks', 'minTrust', 'suppressFlagged'], ['takesHoldersAllowList']);
  if (options.minTrust && typeof options.minTrust !== 'string') throw new TrustFloorError(options.minTrust);
  const ids = hits.flatMap(hit => [hit.chunk_id, hit.ord]);
  if (ids.some(id => !Number.isInteger(id) || Math.abs(id) > 2 ** 31 - 1)) refuseMember('resolveFrozenHits', 'an id that is not a 32-bit integer');
  const excludePrivate = await storePagePolicy(brain, 'resolveFrozenHits', options.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'resolveFrozenHits', excludePrivate as StorePrivacyPolicy | undefined);
  const rows = await storeCall({ member: 'resolveFrozenHits' }, () => brain.resolveFrozenHits({
    hits: hits.map(hit => ({ source_id: String(hit.source_id), slug: String(hit.slug), chunk_id: hit.chunk_id, ord: hit.ord })),
    scope: {
      sourceId: options.sourceId, sourceIds: options.sourceIds,
      excludePrivate: excludePrivate ?? null,
      minTrust: options.minTrust ?? null, suppressFlagged: options.suppressFlagged === true,
      requireSafeChunks: requiresSafeChunks(scope),
    },
  })) as FrozenHitRow[];
  return rows.map(row => ({ ...row, ord: Number(row.ord), page_id: Number(row.page_id),
    effective_date: row.effective_date == null ? null : new Date(row.effective_date) }));
};

/**
 * Deletes every chunk of the page except `keepIds`, keeping the text seal (unlike deleteChunks); the slug is matched as
 * written, in `opts.sourceId` (the default source when unset). The SQL engines bind the ids into `int[]`, so an id that
 * is not an int4 is refused rather than guessed at.
 */
export const deleteChunksExcept: StoreMember<[slug: string, keepIds: readonly number[], opts?: { sourceId?: string }], void> =
  async (brain, slug, keepIds, opts) => {
    if (keepIds.some(id => !Number.isInteger(id) || Math.abs(id) > 2 ** 31 - 1)) refuseMember('deleteChunksExcept', 'an id that is not a 32-bit integer');
    const { sourceId } = takeOptions('deleteChunksExcept', opts, ['sourceId']) as { sourceId?: string };
    await storeCall({ member: 'deleteChunksExcept', slug }, () => brain.deleteChunksExcept({ slug, keepIds: [...keepIds], sourceId: sourceId ?? 'default' }));
  };

export const countChunklessPagesWithContent: StoreMember<[opts?: { sourceId?: string }], number> = (brain, opts) => {
  const options = takeOptions('countChunklessPagesWithContent', opts, ['sourceId']);
  return storeCall({ member: 'countChunklessPagesWithContent' }, () => brain.countChunklessPagesWithContent(options));
};

export const listChunklessPagesWithContent: StoreMember<[opts?: { batchSize?: number; afterPageId?: number; sourceId?: string }], ChunklessPageRow[]> =
  (brain, opts) => {
    const options = takeOptions('listChunklessPagesWithContent', opts, ['batchSize', 'afterPageId', 'sourceId']);
    return storeCall({ member: 'listChunklessPagesWithContent' }, () => brain.listChunklessPagesWithContent(options));
  };


/** The text chunk a get_page window centers on, at the page's live generation. */
export const readWindowChunk: StoreMember<[chunkId: number, pageId: number], WindowChunkRow | null> = async (brain, chunkId, pageId) => {
  if (!Number.isSafeInteger(chunkId) || !Number.isSafeInteger(pageId)) refuseMember('readWindowChunk', 'a chunk or page id that is not an integer');
  const row: WindowChunkRow | null = await storeCall({ member: 'readWindowChunk' }, () => brain.readWindowChunk(chunkId, pageId));
  return row ?? null;
};

/** The page's live-generation chunk count and how many have a vector (get_page body none). */
export const countPageChunks: StoreMember<[pageId: number], PageChunkCounts> = async (brain, pageId) => {
  if (!Number.isSafeInteger(pageId)) refuseMember('countPageChunks', 'a page id that is not an integer');
  const counts: { total: number | string; embedded: number | string } = await storeCall({ member: 'countPageChunks' }, () => brain.countPageChunks(pageId));
  return { total: Number(counts.total), embedded: Number(counts.embedded) };
};

/** Withdrawal discovery's chunk scan (engine-sql/withdrawal-discovery.ts); the store reads only each key's subject and patterns. */
export const listWithdrawalChunks: StoreMember<[sourceId: string, keys: WithdrawalChunkKey[], opts: { after: number; limit: number; subjects: string[] | null }], WithdrawalChunkRow[]> =
  async (brain, sourceId, keys, opts) => {
    if (!Number.isSafeInteger(opts.after) || !Number.isSafeInteger(opts.limit)) refuseMember('listWithdrawalChunks', 'an after or limit that is not an integer');
    const rows: WithdrawalChunkRow[] = await storeCall({ member: 'listWithdrawalChunks' }, () => brain.listWithdrawalChunks({
      sourceId, keys: keys.map(k => ({ subject: k.subject, patterns: k.patterns })), after: opts.after, limit: Math.max(0, opts.limit), subjects: opts.subjects,
    }));
    return rows.map(r => ({ ...r, id: Number(r.id), page_id: Number(r.page_id) }));
  };

export const deleteChunksForPages: StoreMember<[pageIds: readonly number[]], void> = async (brain, pageIds) => {
  const ids = int32Ids('deleteChunksForPages', pageIds);
  await storeCall({ member: 'deleteChunksForPages' }, () => brain.deleteChunksForPages(ids));
};
