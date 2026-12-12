/**
 * Part 5/6 members the 8.4 callers call (engine-members/part56-carried-84.ts), carried from the part 5/6 donor: the Rust store
 * adapters. Export only BrainEngine members from this file (index.ts spreads the whole module).
 */
import type { BrainEngine } from '../../engine.ts';
import { SYMBOL_CHUNK_LOOKUP_LIMIT, type WalkChunkRow } from '../../engine-sql/chunk-reads.ts';
import type { EmbedBacklogRow } from '../../engine-sql/doctor-derived.ts';
import type { EmbedBackfillState } from '../../engine-sql/jobs-status.ts';
import type { LastSyncJobRow } from '../../engine-sql/jobs-checks.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, requireTextColumn, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

interface LiveCountsRow { source_id: string; pages: number; chunks: number; embedded: number }

const cap = (limit: number) => Math.max(1, Math.floor(limit));

/** A page id that is not a positive integer names no page: nothing changes, as PGLite's `WHERE id=$1` matches none. */
const pageIdOf = (member: string, pageId: number): number | null => {
  if (!Number.isSafeInteger(pageId)) refuseMember(member, 'a page id that is not an integer');
  return pageId < 1 ? null : pageId;
};

/** `gbrain sources status`'s page counts (engine-sql/health.ts countLivePagesBySource), from the store's per-source live counts. */
export const countLivePagesBySource: Member<'countLivePagesBySource'> = async brain =>
  (await storeCall({ member: 'countLivePagesBySource' }, () => brain.liveCountsBySource()) as LiveCountsRow[])
    .map(row => ({ source_id: row.source_id, n: Number(row.pages) }));

/** The chunks of live pages per source that has any, and those with a stored vector. The store holds one vector column, so `column` is the text column. */
export const countChunksBySource: Member<'countChunksBySource'> = async brain => {
  await requireTextColumn(brain, 'countChunksBySource');
  return (await storeCall({ member: 'countChunksBySource' }, () => brain.liveCountsBySource()) as LiveCountsRow[])
    .filter(row => Number(row.chunks) > 0)
    .map(row => ({ source_id: row.source_id, total: Number(row.chunks), embedded: Number(row.embedded) }));
};

export const countJobsByStatus: Member<'countJobsByStatus'> = (brain, filter) =>
  storeCall({ member: 'countJobsByStatus' }, () => brain.countJobsByStatus(filter
    ? { name: filter.name ?? null, queue: filter.queue ?? null, statuses: filter.statuses ? [...filter.statuses] : null }
    : null));

export const readSourceJobCounts: Member<'readSourceJobCounts'> = (brain, failedWithinSeconds) =>
  storeCall({ member: 'readSourceJobCounts' }, () => brain.readSourceJobCounts(failedWithinSeconds));

export const readEmbedBackfillBySource: Member<'readEmbedBackfillBySource'> = async (brain, sourceIds) => {
  const rows: EmbedBackfillState[] = await storeCall({ member: 'readEmbedBackfillBySource' }, () => brain.readEmbedBackfillBySource([...sourceIds]));
  return rows.map(r => withDates(r, ['last_completed_at']));
};

/** The store returns the three times as ISO text; PGLite returns `Date`s. */
export const readLastSyncJob: Member<'readLastSyncJob'> = async (brain, sourceId, freshSince) => {
  const row: LastSyncJobRow | null = await storeCall({ member: 'readLastSyncJob' }, () => brain.readLastSyncJob(sourceId, freshSince));
  return row ? withDates(row, ['started_at', 'at', 'usage_limited_since'] as const) : null;
};

export const detachPageOrigin: Member<'detachPageOrigin'> = async (brain, pageId, reason) => {
  const id = pageIdOf('detachPageOrigin', pageId);
  if (id !== null) await storeCall({ member: 'detachPageOrigin' }, () => brain.detachPageOrigin(id, reason));
};

export const listLiveOriginPages: Member<'listLiveOriginPages'> = (brain, sourceId, paths) =>
  storeCall({ member: 'listLiveOriginPages', sourceId }, () => brain.listLiveOriginPages(sourceId, [...paths]));

/** The store takes the query as one shape: `ids`, else `slugs`, else the page past `afterId` (`limit`, `legacy`). */
export const listRepairScanPages: Member<'listRepairScanPages'> = (brain, sourceId, q) =>
  storeCall({ member: 'listRepairScanPages', sourceId }, () => brain.listRepairScanPages(sourceId, {
    ids: 'ids' in q ? q.ids.map(Number) : null, slugs: 'slugs' in q ? [...q.slugs] : null,
    after_id: 'afterId' in q ? Math.max(0, Math.floor(q.afterId)) : 0, limit: 'afterId' in q ? cap(q.limit) : 0, legacy: 'afterId' in q && q.legacy === true,
  }));

export const listLiveSlugOrigins: Member<'listLiveSlugOrigins'> = (brain, slugs, sourceId) =>
  storeCall({ member: 'listLiveSlugOrigins' }, () => brain.listLiveSlugOrigins([...slugs], sourceId ?? null));

export const listPathTwinSlugs: Member<'listPathTwinSlugs'> = (brain, sourceId, paths) =>
  storeCall({ member: 'listPathTwinSlugs' }, () => brain.listPathTwinSlugs(sourceId, [...paths]));

export const readFirstLiveSlugAtPath: Member<'readFirstLiveSlugAtPath'> = async (brain, path) =>
  (await storeCall({ member: 'readFirstLiveSlugAtPath' }, () => brain.readFirstLiveSlugAtPath(path))) || null;

export const listSymbolChunkIds: Member<'listSymbolChunkIds'> = async (brain, lookup, symbols, sourceId) => {
  if (symbols.length === 0) return [];
  return storeCall({ member: 'listSymbolChunkIds' }, () => brain.listSymbolChunkIds({
    symbols: lookup === 'near_symbol' ? [symbols[0]!] : [...symbols], sourceId: sourceId || null, limit: SYMBOL_CHUNK_LOOKUP_LIMIT }));
};

/** The visible chunks among the ids with their pages; the order is put back to the ids' order here, as in engine-sql. */
export const listWalkChunkRows: Member<'listWalkChunkRows'> = async (brain, chunkIds) => {
  const ids = [...chunkIds].map(Number);
  if (!ids.every(Number.isSafeInteger)) refuseMember('listWalkChunkRows', 'a chunk id that is not an integer');
  if (ids.length === 0) return [];
  const found: WalkChunkRow[] = await storeCall({ member: 'listWalkChunkRows' }, () => brain.listWalkChunkRows({ chunkIds: ids }));
  const at = new Map(ids.map((id, i) => [id, i] as const));
  return found.sort((a, b) => (at.get(a.chunk_id) ?? 0) - (at.get(b.chunk_id) ?? 0));
};

/** The store returns the oldest pending-since stamp as ISO text; the SQL engines return a `Date`. */
export const readEmbedBacklogRows: Member<'readEmbedBacklogRows'> = async (brain, column, sourceIds) => {
  const rows: EmbedBacklogRow[] = await storeCall({ member: 'readEmbedBacklogRows' }, () => brain.readEmbedBacklogRows(column, sourceIds));
  return rows.map(r => withDates(r, ['oldest']));
};

export const readFirstDue: Member<'readFirstDue'> = (brain, sourceIds) =>
  storeCall({ member: 'readFirstDue' }, () => brain.readFirstDue(sourceIds));

export const readRenameIdentityRows: Member<'readRenameIdentityRows'> = (brain, sourceId, paths, slugs) =>
  storeCall({ member: 'readRenameIdentityRows', sourceId }, () => brain.readRenameIdentityRows(sourceId, [...paths], [...slugs]));
