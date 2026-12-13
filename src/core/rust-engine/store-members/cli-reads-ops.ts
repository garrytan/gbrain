import type { PrivateOnlySlugScope } from '../../engine-sql/page-visibility.ts';
import type { ExactRescanChunkRow, ExactSnippetChunkRow, ExactSnippetKey, ExtractionPendingRow, RankCoverageRow, WantedPageRow } from '../../engine-sql/cli-reads-ops.ts';
import type { ExactIdentityRow, ExactIdentityStatementOpts } from '../../engine-sql/exact-identity.ts';
import type { RankCoverageStatementOpts, RankEntitiesStatementOpts, RankEntityRow } from '../../engine-sql/graph-rank.ts';
import { ALIAS_DERIVATION_VERSION, MENTION_EXTRACTOR_VERSION } from '../../mentions/versions.ts';
import type { ExactScanOpts, ExactBatchRow } from '../../search/exact-scan.ts';
import type { StoreBrain } from '../store.ts';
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

/**
 * A remote caller's `remote` option as the store takes it: `excludePrivate` stays, and the caller's page policy rides along
 * as `remote.policy` (the store never guesses the caller). An option the SQL statement has no such key for refuses by name.
 */
async function remoteWithPolicy(brain: StoreBrain, member: string, remote: { excludePrivate: boolean } | undefined): Promise<{ excludePrivate: boolean; policy: unknown } | undefined> {
  if (remote === undefined) return undefined;
  const taken = takeOptions(member, remote, ['excludePrivate']);
  const policy = await storePagePolicy(brain, member, taken.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, policy);
  return { excludePrivate: taken.excludePrivate === true, policy: policy ?? null };
}

/**
 * whois: the live pages whose title, slug basename, page alias, email or phone digits equal a probe, by `(source_id, slug)`.
 * `includeMarked` (the contact write path, which reads pages marked for re-derivation) is not served and refuses by name.
 * `includeCopyMeta` (the owner identity) adds each page's `canonical_page` and `redirect_to` values and its identity link.
 */
export const listExactIdentityCandidates: StoreMember<[opts: ExactIdentityStatementOpts], ExactIdentityRow[]> = async (brain, opts) => {
  const taken = takeOptions('listExactIdentityCandidates', opts, ['probes', 'sourceIds', 'types', 'remote', 'emailsOnly', 'includeCopyMeta', 'limit']);
  const remote = await remoteWithPolicy(brain, 'listExactIdentityCandidates', taken.remote as { excludePrivate: boolean } | undefined);
  return storeCall({ member: 'listExactIdentityCandidates' }, () =>
    brain.listExactIdentityCandidates({ ...taken, ...(remote ? { remote } : {}) })) as Promise<ExactIdentityRow[]>;
};

/** rank_entities: the ranked rows; a remote caller's page policy rides along as `remote.policy`. `timeoutMs` is the statement deadline SQL engines set; the store has none. */
export const rankEntities: StoreMember<[opts: RankEntitiesStatementOpts, timeoutMs: number], RankEntityRow[]> = async (brain, opts) => {
  const taken = takeOptions('rankEntities', opts, ['direction', 'types', 'sourceIds', 'linkType', 'includeMentions', 'limit', 'foldedCap', 'remote']);
  const remote = await remoteWithPolicy(brain, 'rankEntities', taken.remote as { excludePrivate: boolean } | undefined);
  return storeCall({ member: 'rankEntities' }, () =>
    brain.rankEntities({ ...taken, ...(remote ? { remote } : {}) })) as Promise<RankEntityRow[]>;
};

/** rank_entities' remote coverage of one source; the mention and alias version stamps ride along, since the store keeps the page state and not the versions. */
export const readRankCoverage: StoreMember<[opts: RankCoverageStatementOpts, timeoutMs: number], RankCoverageRow> = async (brain, opts) => {
  const taken = takeOptions('readRankCoverage', opts, ['sourceId', 'versionTs', 'mentionTypes', 'excludePrivate']);
  const excludePrivate = await storePagePolicy(brain, 'readRankCoverage', taken.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'readRankCoverage', excludePrivate);
  return storeCall({ member: 'readRankCoverage', sourceId: taken.sourceId as string }, () => brain.readRankCoverage({
    sourceId: taken.sourceId, versionTs: taken.versionTs, mentionTypes: taken.mentionTypes,
    excludePrivate: excludePrivate ?? null, mentionVersion: MENTION_EXTRACTOR_VERSION, aliasVersion: ALIAS_DERIVATION_VERSION,
  })) as Promise<RankCoverageRow>;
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
