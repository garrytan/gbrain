import type {ChatCensusRow} from '../../engine-sql/list-reads.ts';
import {privatePagesFilterFragment,withoutCallerAccess} from '../../search/private-visibility.ts';
import {refuseUnmodelledLineage,storePageTextPolicy,type StorePrivacyPolicy} from './private-provenance.ts';
import type { PageReadPolicy } from '../../types.ts';
import type { PageSourceIdRow, TargetProbeSqlRow } from '../../engine-sql/list-reads.ts';
import { takeOptions } from './common.ts';
import type { StoreBrain } from '../store.ts';
import { storePagePolicy } from './private-provenance.ts';
import { storeCall, type StoreMember } from './common.ts';
export const listLiveSlugSourceIds: StoreMember<[slug: string], string[]> = async (brain, slug) =>
  (await storeCall({ member: 'listLiveSlugSourceIds' }, () => brain.listLiveSlugSourceIds(slug))) as string[];

async function policyScope(brain: StoreBrain, member: string, policy: PageReadPolicy | undefined): Promise<Record<string, unknown>> {
  if (policy === undefined || policy === null) return { live: true };
  const taken = takeOptions(member, policy, ['sourceId', 'sourceIds', 'excludePrivate', 'minTrust', 'suppressFlagged'], ['requireSafeChunks', 'takesHoldersAllowList']);
  return {
    sourceId: taken.sourceId, sourceIds: taken.sourceIds, live: true,
    excludePrivate: await storePagePolicy(brain, member, taken.excludePrivate, { callerReaders: true }) ?? null,
    minTrust: taken.minTrust || null,
    suppressFlagged: taken.suppressFlagged === true,
  };
}

export const resolveChainAnchorRows: StoreMember<[slug: string, policy: PageReadPolicy], PageSourceIdRow[]> = async (brain, slug, policy) => {
  const scope = await policyScope(brain, 'resolveChainAnchorRows', policy);
  await refuseUnmodelledLineage(brain, 'resolveChainAnchorRows', scope.excludePrivate as StorePrivacyPolicy | undefined, {slug});
  const rows = (await storeCall({ member: 'resolveChainAnchorRows' }, () => brain.resolveChainAnchorRows(slug, scope))) as PageSourceIdRow[];
  return rows.map(r => ({ id: Number(r.id), source_id: r.source_id }));
};

export const probeTargetRows: StoreMember<[slug: string, policy: PageReadPolicy, chunkManifest?: boolean], TargetProbeSqlRow[]> = async (brain, slug, policy, chunkManifest = true) => {
  // The store keeps source ids in byte order; SQL keeps its database collation, as the original probeTarget query did.
  const scope = await policyScope(brain, 'probeTargetRows', policy);
  await refuseUnmodelledLineage(brain, 'probeTargetRows', scope.excludePrivate as StorePrivacyPolicy | undefined, {slug});
  const rows = await storeCall({ member: 'probeTargetRows' }, () => brain.probeTargetRows(slug, scope, chunkManifest !== false)) as TargetProbeSqlRow[];
  return rows.map(row => ({ ...row, chunks: Number(row.chunks), embedded: Number(row.embedded), current: row.current === true,
    chunker_version: row.chunker_version == null ? null : Number(row.chunker_version) }));
};

export const readRetainedSources: StoreMember<[sourceIds: readonly string[]], string[]> = async (brain, sourceIds) =>
  (await storeCall({ member: 'readRetainedSources' }, () => brain.readRetainedSources([...sourceIds]))) as string[];

export const readChatCensusRows: StoreMember<[sourceIds: readonly string[], chatTypes: readonly string[], dmTypes: readonly string[], hidePrivate: boolean], ChatCensusRow[]> = async (brain, sourceIds, chatTypes, dmTypes, hidePrivate) => {
  const excludePrivate = hidePrivate ? storePageTextPolicy('readChatCensusRows', () => withoutCallerAccess(() => privatePagesFilterFragment('p'))) : null;
  await refuseUnmodelledLineage(brain, 'readChatCensusRows', excludePrivate ?? undefined);
  return (await storeCall({ member: 'readChatCensusRows' }, () => brain.readChatCensusRows({ sourceIds: [...sourceIds], chatTypes: [...chatTypes], dmTypes: [...dmTypes], excludePrivate }))) as ChatCensusRow[];
};
