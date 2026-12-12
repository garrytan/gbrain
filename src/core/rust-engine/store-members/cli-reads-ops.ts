import type { PrivateOnlySlugScope } from '../../engine-sql/page-visibility.ts';
import type { ExactRescanChunkRow, ExactSnippetChunkRow, ExactSnippetKey, ExtractionPendingRow, WantedPageRow } from '../../engine-sql/cli-reads-ops.ts';
import type { ExactScanOpts, ExactBatchRow } from '../../search/exact-scan.ts';
import { takeOptions } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';
import { storeCall, type StoreMember } from './common.ts';
export const nextLivePageAfter: StoreMember<[afterPageId: number], { id: number; slug: string; source_id: string } | null> =
  (brain, afterPageId) => storeCall({ member: 'nextLivePageAfter' }, () => brain.nextLivePageAfter(afterPageId));

export const scanExactBatch: StoreMember<[opts: ExactScanOpts, afterPageId: number, batchPages: number, timeoutMs: number], ExactBatchRow[] | null> =
  async (brain, opts, afterPageId, batchPages) => {
    const taken = takeOptions('scanExactBatch', opts,
      ['phrase', 'caseSensitive', 'sourceId', 'sourceIds', 'types', 'slugPrefix', 'excludeSlugPrefixes', 'remote', 'excludePrivate'],
      ['limit', 'afterPageId', 'deadlineMs', 'batchPages']);
    const words = String(taken.phrase ?? '').trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return null;
    const longest = words.reduce((a, b) => (b.length > a.length ? b : a));
    const excludePrivate = await storePagePolicy(brain, 'scanExactBatch', taken.excludePrivate, { callerReaders: true });
    await refuseUnmodelledLineage(brain, 'scanExactBatch', excludePrivate);
    return storeCall({ member: 'scanExactBatch' }, () => brain.scanExactBatch({
      words, longest, caseSensitive: taken.caseSensitive === true,
      sourceId: taken.sourceId, sourceIds: taken.sourceIds, types: taken.types, slugPrefix: taken.slugPrefix,
      excludeSlugPrefixes: taken.excludeSlugPrefixes ?? [], after: afterPageId, batchPages,
      remote: taken.remote === true, excludePrivate: excludePrivate ?? null,
    }));
  };

/** search_exact's held-snippet check: per key, its visible stored chunk when it holds the snippet; `excludePrivate` sends the caller's page policy. */
export const readExactSnippetChunks: StoreMember<[keys: readonly ExactSnippetKey[], opts: { excludePrivate: boolean }], ExactSnippetChunkRow[]> = async (brain, keys, opts) => {
  const excludePrivate = await storePagePolicy(brain, 'readExactSnippetChunks', opts?.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'readExactSnippetChunks', excludePrivate);
  return storeCall({ member: 'readExactSnippetChunks' }, () => brain.readExactSnippetChunks({ keys, excludePrivate: excludePrivate ?? null }));
};

/** search_exact's rescan: the visible chunks past the safe-chunk fence of `pageIds`; `excludePrivate` sends the caller's page policy. */
export const listExactRescanChunks: StoreMember<[pageIds: readonly number[], opts: { excludePrivate: boolean }], ExactRescanChunkRow[]> = async (brain, pageIds, opts) => {
  const excludePrivate = await storePagePolicy(brain, 'listExactRescanChunks', opts?.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'listExactRescanChunks', excludePrivate);
  return storeCall({ member: 'listExactRescanChunks' }, () => brain.listExactRescanChunks({ pageIds, excludePrivate: excludePrivate ?? null }));
};

type WantedPagesOptions = { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number };

export const listWantedPages: StoreMember<[opts: WantedPagesOptions], { total: number; rows: WantedPageRow[] }> = async (brain, opts) => {
  const query = takeOptions('listWantedPages', opts, ['sourceId', 'sourceIds', 'limit', 'offset', 'excludePrivate']);
  const excludePrivate = await storePagePolicy(brain, 'listWantedPages', query.excludePrivate, { callerReaders: true }) ?? null;
  await refuseUnmodelledLineage(brain, 'listWantedPages', excludePrivate ?? undefined);
  return storeCall({ member: 'listWantedPages' }, () => brain.listWantedPages({ ...query, excludePrivate }));
};

/**
 * The unverified auto-extracted pages, newest first. `excludePrivate` sends the caller's page policy, as the SQL
 * statement adds `privatePagesFilterForCaller`; an explicit empty `sourceIds` names no source and reads no page.
 */
export const listExtractionPendingPages: StoreMember<[opts: { sourceIds?: string[]; sourceId?: string; excludePrivate?: boolean; limit: number; offset: number }], ExtractionPendingRow[]> =
  async (brain, opts) => {
    const taken = takeOptions('listExtractionPendingPages', opts, ['sourceIds', 'sourceId', 'excludePrivate', 'limit', 'offset']);
    const excludePrivate = await storePagePolicy(brain, 'listExtractionPendingPages', taken.excludePrivate, { callerReaders: true });
    await refuseUnmodelledLineage(brain, 'listExtractionPendingPages', excludePrivate);
    if (Array.isArray(taken.sourceIds) && taken.sourceIds.length === 0) return [];
    return storeCall({ member: 'listExtractionPendingPages' }, () => brain.listExtractionPendingPages({
      sourceIds: taken.sourceIds, sourceId: taken.sourceId, limit: taken.limit, offset: taken.offset, excludePrivate: excludePrivate ?? null,
    })) as Promise<ExtractionPendingRow[]>;
  };

export const readPrivateOnlySlugs: StoreMember<[slugs: readonly string[], scope?: PrivateOnlySlugScope, opts?: { includeDeleted?: boolean }], string[]> =
  async (brain, slugs, scope, opts) => {
    const taken = takeOptions('readPrivateOnlySlugs', scope, ['sourceId', 'sourceIds']);
    const { includeDeleted } = takeOptions('readPrivateOnlySlugs', opts, ['includeDeleted']);
    if (slugs.length === 0 || Array.isArray(taken.sourceIds) && taken.sourceIds.length === 0) return [];
    const policy = await storePagePolicy(brain, 'readPrivateOnlySlugs', true, { callerReaders: true })!;
    await refuseUnmodelledLineage(brain, 'readPrivateOnlySlugs', policy);
    const sourceIds = Array.isArray(taken.sourceIds) && taken.sourceIds.length > 0 ? [...taken.sourceIds as string[]] : null;
    const sourceId = sourceIds === null && typeof taken.sourceId === 'string' && taken.sourceId !== '' ? taken.sourceId : null;
    return storeCall({ member: 'readPrivateOnlySlugs', sourceId: sourceId ?? undefined }, () =>
      brain.readPrivateOnlySlugs([...slugs], sourceId, sourceIds, includeDeleted === true, policy)) as Promise<string[]>;
  };
