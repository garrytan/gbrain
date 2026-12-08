/**
 * The CLI search and graph reads (BrainEngine scanExactBatch, nextLivePageAfter, listExactIdentityCandidates,
 * rankEntities, readRankCoverage, readExactSnippetChunks, listExactRescanChunks, listExtractionPendingPages), served by gbrain-store `cli_reads::reads`. What the store does not keep
 * (trust tiers, page aliases) and what each member answers for it:
 * rust/docs/store/cli-reads-ops.md.
 */
import { ALIAS_DERIVATION_VERSION, MENTION_EXTRACTOR_VERSION } from '../../mentions/versions.ts';
import type { ExactRescanChunkRow, ExactSnippetChunkRow, ExactSnippetKey, ExtractionPendingRow, RankCoverageRow } from '../../engine-sql/cli-reads-ops.ts';
import type { ExactIdentityRow, ExactIdentityStatementOpts } from '../../engine-sql/exact-identity.ts';
import type { RankCoverageStatementOpts, RankEntitiesStatementOpts, RankEntityRow } from '../../engine-sql/graph-rank.ts';
import type { ExactBatchRow, ExactScanOpts } from '../../search/exact-scan.ts';
import { storeCall, takeOptions, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';
import type { PrivateOnlySlugScope } from '../../engine-sql/page-visibility.ts';
import type { WantedPageRow } from '../../engine-sql/cli-reads-ops.ts';

/**
 * One batch of the exact-phrase scan. The words split as `phrasePattern` splits them; the store matches them joined
 * by `[[:space:]]+`. A remote caller matches only safe-fenced chunks and sees a page below the fence as `unsealed`;
 * `excludePrivate` sends the caller's page policy. `minTrust` refuses: the store keeps no trust tiers.
 */
export const scanExactBatch: StoreMember<[opts: ExactScanOpts, afterPageId: number, batchPages: number, timeoutMs: number], ExactBatchRow[] | null> =
  async (brain, opts, afterPageId, batchPages) => {
    const taken = takeOptions('scanExactBatch', opts,
      ['phrase', 'caseSensitive', 'sourceId', 'sourceIds', 'types', 'slugPrefix', 'excludeSlugPrefixes', 'remote', 'excludePrivate'],
      ['limit', 'afterPageId', 'deadlineMs', 'batchPages']);
    const words = String(taken.phrase ?? '').trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return null;
    const longest = words.reduce((a, b) => (b.length > a.length ? b : a));
    const excludePrivate = storePagePolicy('scanExactBatch', taken.excludePrivate, { callerReaders: true });
    return storeCall({ member: 'scanExactBatch' }, () => brain.scanExactBatch({
      words, longest, caseSensitive: taken.caseSensitive === true,
      sourceId: taken.sourceId, sourceIds: taken.sourceIds, types: taken.types, slugPrefix: taken.slugPrefix,
      excludeSlugPrefixes: taken.excludeSlugPrefixes ?? [], after: afterPageId, batchPages,
      remote: taken.remote === true, excludePrivate: excludePrivate ?? null,
    }));
  };

type WantedPagesOptions = { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number };

export const nextLivePageAfter: StoreMember<[afterPageId: number], { id: number; slug: string; source_id: string } | null> =
  (brain, afterPageId) => storeCall({ member: 'nextLivePageAfter' }, () => brain.nextLivePageAfter(afterPageId));

/** A remote private read carries the page policy the store can evaluate. */
function withRemotePolicy<T extends { remote?: { excludePrivate?: boolean } }>(member: string, opts: T): T {
  if (!opts.remote?.excludePrivate) return opts;
  return { ...opts, remote: { ...opts.remote, policy: storePagePolicy(member, true, { callerReaders: true }) } };
}

export const listExactIdentityCandidates: StoreMember<[opts: ExactIdentityStatementOpts], ExactIdentityRow[]> = (brain, opts) => {
  const sent = withRemotePolicy('listExactIdentityCandidates', opts);
  return storeCall({ member: 'listExactIdentityCandidates' }, () => brain.listExactIdentityCandidates(sent));
};

export const rankEntities: StoreMember<[opts: RankEntitiesStatementOpts, timeoutMs: number], RankEntityRow[]> = (brain, opts) => {
  const sent = withRemotePolicy('rankEntities', opts);
  return storeCall({ member: 'rankEntities' }, () => brain.rankEntities(sent));
};

export const listExtractionPendingPages: StoreMember<[opts: { sourceIds?: string[]; sourceId?: string; limit: number; offset: number }], ExtractionPendingRow[]> =
  (brain, opts) => storeCall({ member: 'listExtractionPendingPages' }, () => brain.listExtractionPendingPages(opts));

/**
 * rank_entities' remote coverage for one source. `excludePrivate` sends the caller's page policy, so a page the caller
 * cannot read never makes coverage behind; with `mentionTypes` the store reads the mention pass's page state at this
 * binary's extractor and alias versions.
 */
export const readRankCoverage: StoreMember<[opts: RankCoverageStatementOpts, timeoutMs: number], RankCoverageRow> = (brain, opts) => {
  const taken = takeOptions('readRankCoverage', opts, ['sourceId', 'versionTs', 'mentionTypes', 'excludePrivate']);
  const excludePrivate = storePagePolicy('readRankCoverage', taken.excludePrivate, { callerReaders: true });
  return storeCall({ member: 'readRankCoverage' }, () => brain.readRankCoverage({
    sourceId: taken.sourceId, versionTs: taken.versionTs, mentionTypes: taken.mentionTypes, excludePrivate: excludePrivate ?? null,
    mentionVersion: MENTION_EXTRACTOR_VERSION, aliasVersion: ALIAS_DERIVATION_VERSION,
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

export const listWantedPages: StoreMember<[opts: WantedPagesOptions], { total: number; rows: WantedPageRow[] }> = (brain, opts) => {
  const query = takeOptions('listWantedPages', opts, ['sourceId', 'sourceIds', 'limit', 'offset', 'excludePrivate']);
  const excludePrivate = storePagePolicy('listWantedPages', query.excludePrivate, { callerReaders: true }) ?? null;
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
