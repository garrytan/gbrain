import type { PrivateOnlySlugScope } from '../../engine-sql/page-visibility.ts';
import type { ExactRescanChunkRow, ExactSnippetChunkRow, ExactSnippetKey, WantedPageRow } from '../../engine-sql/cli-reads-ops.ts';
import type { ExactScanOpts, ExactBatchRow } from '../../search/exact-scan.ts';
import type { ExactIdentityRow, ExactIdentityStatementOpts } from '../../engine-sql/exact-identity.ts';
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
    const excludePrivate = storePagePolicy('scanExactBatch', taken.excludePrivate, { callerReaders: true });
    await refuseUnmodelledLineage(brain, 'scanExactBatch', excludePrivate);
    return storeCall({ member: 'scanExactBatch' }, () => brain.scanExactBatch({
      words, longest, caseSensitive: taken.caseSensitive === true,
      sourceId: taken.sourceId, sourceIds: taken.sourceIds, types: taken.types, slugPrefix: taken.slugPrefix,
      excludeSlugPrefixes: taken.excludeSlugPrefixes ?? [], after: afterPageId, batchPages,
      remote: taken.remote === true, excludePrivate: excludePrivate ?? null,
    }));
  };

/** search_exact's held-snippet check: per key, its visible stored chunk when it holds the snippet; `excludePrivate` sends the caller's page policy. */
export const readExactSnippetChunks: StoreMember<[keys: readonly ExactSnippetKey[], opts: { excludePrivate: boolean }], ExactSnippetChunkRow[]> = (brain, keys, opts) => {
  const excludePrivate = storePagePolicy('readExactSnippetChunks', opts?.excludePrivate, { callerReaders: true });
  return storeCall({ member: 'readExactSnippetChunks' }, () => brain.readExactSnippetChunks({ keys, excludePrivate: excludePrivate ?? null }));
};

/** search_exact's rescan: the visible chunks past the safe-chunk fence of `pageIds`; `excludePrivate` sends the caller's page policy. */
export const listExactRescanChunks: StoreMember<[pageIds: readonly number[], opts: { excludePrivate: boolean }], ExactRescanChunkRow[]> = (brain, pageIds, opts) => {
  const excludePrivate = storePagePolicy('listExactRescanChunks', opts?.excludePrivate, { callerReaders: true });
  return storeCall({ member: 'listExactRescanChunks' }, () => brain.listExactRescanChunks({ pageIds, excludePrivate: excludePrivate ?? null }));
};

type WantedPagesOptions = { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number };

export const listWantedPages: StoreMember<[opts: WantedPagesOptions], { total: number; rows: WantedPageRow[] }> = async (brain, opts) => {
  const query = takeOptions('listWantedPages', opts, ['sourceId', 'sourceIds', 'limit', 'offset', 'excludePrivate']);
  const excludePrivate = storePagePolicy('listWantedPages', query.excludePrivate, { callerReaders: true }) ?? null;
  await refuseUnmodelledLineage(brain, 'listWantedPages', excludePrivate ?? undefined);
  return storeCall({ member: 'listWantedPages' }, () => brain.listWantedPages({ ...query, excludePrivate }));
};

export const readPrivateOnlySlugs: StoreMember<[slugs: readonly string[], scope?: PrivateOnlySlugScope, opts?: { includeDeleted?: boolean }], string[]> =
  async (brain, slugs, scope, opts) => {
    const taken = takeOptions('readPrivateOnlySlugs', scope, ['sourceId', 'sourceIds']);
    const { includeDeleted } = takeOptions('readPrivateOnlySlugs', opts, ['includeDeleted']);
    if (slugs.length === 0 || Array.isArray(taken.sourceIds) && taken.sourceIds.length === 0) return [];
    const policy = storePagePolicy('readPrivateOnlySlugs', true, { callerReaders: true })!;
    await refuseUnmodelledLineage(brain, 'readPrivateOnlySlugs', policy);
    const sourceIds = Array.isArray(taken.sourceIds) && taken.sourceIds.length > 0 ? [...taken.sourceIds as string[]] : null;
    const sourceId = sourceIds === null && typeof taken.sourceId === 'string' && taken.sourceId !== '' ? taken.sourceId : null;
    return storeCall({ member: 'readPrivateOnlySlugs', sourceId: sourceId ?? undefined }, () =>
      brain.readPrivateOnlySlugs([...slugs], sourceId, sourceIds, includeDeleted === true, policy)) as Promise<string[]>;
  };

/**
 * whois, the owner identity and contact linking: the exact identity candidates. A remote caller reads no quarantined
 * page; with `excludePrivate` it sends the caller's page policy (the store refuses a policy it cannot read).
 */
export const listExactIdentityCandidates: StoreMember<[opts: ExactIdentityStatementOpts], ExactIdentityRow[]> = async (brain, opts) => {
  const member = 'listExactIdentityCandidates';
  const taken = takeOptions(member, opts, ['probes', 'sourceIds', 'types', 'remote', 'emailsOnly', 'includeMarked', 'limit']);
  const { excludePrivate } = takeOptions(member, taken.remote as object | undefined, ['excludePrivate']);
  const policy = storePagePolicy(member, excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, policy);
  const remote = taken.remote ? { excludePrivate: excludePrivate === true, ...(policy ? { policy } : {}) } : null;
  return storeCall({ member }, () => brain.listExactIdentityCandidates({ ...taken, remote })) as Promise<ExactIdentityRow[]>;
};
