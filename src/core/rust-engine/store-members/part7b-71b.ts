/** Part 7b (7.1 cycle, held, recall and other fact reads): the Rust store adapters for the members in engine-members/part7b-71b.ts. */
import type { PageReadScope } from '../../types.ts';
import type { Part7b71bMembers } from '../../engine-members/part7b-71b.ts';
import { privateFactFilterForCaller, privatePagesFilterFragment, remoteReadFloorSql } from '../../search/private-visibility.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { withDates } from '../store-codec.ts';
import { FACTS_FENCE_BEGIN } from '../../facts-fence.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePageTextPolicy, storePagePolicy, storePrivacyPolicy } from './private-provenance.ts';

type Member<K extends keyof Part7b71bMembers> = Part7b71bMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
type Row = Record<string, unknown>;
const guarded = <T>(fn: () => Promise<T>): Promise<T> => { throwIfRequestAborted(); return fn(); };
const call = <T>(member: string, sourceId: string | undefined, fn: () => Promise<T>): Promise<T> => guarded(() => storeCall({ member, sourceId }, fn));
const safeIds = (member: string, ids: readonly number[]) => { if (!ids.every(Number.isSafeInteger)) refuseMember(member, 'a fact id that is not an integer'); };
const dated = (rows: Row[], cols: readonly string[]) => rows.map(row => withDates(row, cols)) as never;
const FENCE_DATES = ['valid_from', 'valid_until'] as const;

export const listFreshExtractionOutcomes: Member<'listFreshExtractionOutcomes'> = (brain, sourceId, slugs, sources, preferredSource) =>
  call('listFreshExtractionOutcomes', sourceId, () => brain.listFreshExtractionOutcomes({ sourceId, slugs, sources, preferredSource }));
export const listFenceRowGroups: Member<'listFenceRowGroups'> = brain => call('listFenceRowGroups', undefined, () => brain.listFenceRowGroups());
export const countLegacyFactsPending: Member<'countLegacyFactsPending'> = (brain, sourceId) => call('countLegacyFactsPending', sourceId, () => brain.countLegacyFactsPending(sourceId));
/** The store reads integer count thresholds (the SQL casts `$2::int`) and a finite share. */
export const findBulkFactDays: Member<'findBulkFactDays'> = (brain, sourceIds, rule) => {
  if (!Number.isInteger(rule.min_facts) || !Number.isInteger(rule.min_entities)) refuseMember('findBulkFactDays', 'a count threshold that is not an integer');
  if (!Number.isFinite(rule.min_share)) refuseMember('findBulkFactDays', 'a share threshold that is not finite');
  return call('findBulkFactDays', undefined, () => brain.findBulkFactDays({ sourceIds: sourceIds ?? null, rule: { minFacts: rule.min_facts, minShare: rule.min_share, minEntities: rule.min_entities } }));
};
export const readFenceRowOccupant: Member<'readFenceRowOccupant'> = async (brain, sourceId, slug, rowNum) => {
  if (!Number.isSafeInteger(rowNum)) refuseMember('readFenceRowOccupant', 'a row number that is not an integer');
  const id = await call('readFenceRowOccupant', sourceId, () => brain.readFenceRowOccupant({ sourceId, slug, rowNum }));
  return id == null ? null : Number(id);
};
export const readFenceRowNumHint: Member<'readFenceRowNumHint'> = async (brain, sourceId, slug) =>
  Number(await call('readFenceRowNumHint', sourceId, () => brain.maxFenceRowNum({ sourceId, slug })) ?? 0);
export const listFenceRowSupersession: Member<'listFenceRowSupersession'> = async (brain, sourceId, slug) =>
  dated(await call('listFenceRowSupersession', sourceId, () => brain.listFenceRowSupersession({ sourceId, slug })), ['expired_at']);
export const listHeldWideningFactIds: Member<'listHeldWideningFactIds'> = (brain, sourceId, ids) => {
  safeIds('listHeldWideningFactIds', ids);
  return call('listHeldWideningFactIds', sourceId, () => brain.listHeldWideningFactIds({ sourceId, ids: ids.map(Number) }));
};
export const listExpirableFactIdsOfDeletedPage: Member<'listExpirableFactIdsOfDeletedPage'> = (brain, sourceId, slug, pageId) =>
  call('listExpirableFactIdsOfDeletedPage', sourceId, () => brain.listExpirableFactIdsOfDeletedPage({ sourceId, slug, pageId }));
export const readDeletedPageBody: Member<'readDeletedPageBody'> = (brain, sourceId, slug) => call('readDeletedPageBody', sourceId, () => brain.readDeletedPageBody({ sourceId, slug }));
export const listOntologyObservationSlugs: Member<'listOntologyObservationSlugs'> = (brain, sourceId) => call('listOntologyObservationSlugs', sourceId, () => brain.listOntologyObservationSlugs(sourceId));
export const listDeletedPageSlugsWithActiveFacts: Member<'listDeletedPageSlugsWithActiveFacts'> = (brain, sourceId) =>
  call('listDeletedPageSlugsWithActiveFacts', sourceId, () => brain.listDeletedPageSlugsWithActiveFacts(sourceId));
/** A `days` text the SQL appends ` days` to: the store reads a signed decimal number and refuses any other interval text. */
const PLAIN_DAYS = /^[+-]?\d{1,6}(\.\d{1,6})?$/;
export const listHeldFactRows: Member<'listHeldFactRows'> = async (brain, sourceId, days) => {
  if (!PLAIN_DAYS.test(days)) refuseMember('listHeldFactRows', 'a days text that is not a plain number');
  return dated(await call('listHeldFactRows', sourceId, () => brain.listHeldFactRows({ sourceId, days })), FENCE_DATES);
};
export const listFencedFactsOfMissingPages: Member<'listFencedFactsOfMissingPages'> = (brain, sourceId) =>
  call('listFencedFactsOfMissingPages', sourceId, () => brain.listFencedFactsOfMissingPages({ sourceId }));
/** The store matches the fence marker as plain text, as the SQL's `LIKE '%marker%'` does. */
export const listFactsReconcileBacklog: Member<'listFactsReconcileBacklog'> = brain =>
  call('listFactsReconcileBacklog', undefined, () => brain.listFactsReconcileBacklog({ marker: FACTS_FENCE_BEGIN }));
/** The entity travels as the page args' `slug`. */
export const readHeldAccessState: Member<'readHeldAccessState'> = (brain, sourceId, entity) =>
  call('readHeldAccessState', sourceId, () => brain.readHeldAccessState({ sourceId, slug: entity }));
export const listHeldMoveRows: Member<'listHeldMoveRows'> = async (brain, sourceId) =>
  dated(await call('listHeldMoveRows', sourceId, () => brain.listHeldMoveRows({ sourceId })), FENCE_DATES);
export const listStruckHeldRows: Member<'listStruckHeldRows'> = (brain, sourceId) => call('listStruckHeldRows', sourceId, () => brain.listStruckHeldRows({ sourceId }));
export const readHeldRowVisibility: Member<'readHeldRowVisibility'> = async (brain, sourceId, slug) => {
  const policy = storePageTextPolicy('readHeldRowVisibility', () => privatePagesFilterFragment('p'));
  await refuseUnmodelledLineage(brain, 'readHeldRowVisibility', policy);
  return call('readHeldRowVisibility', sourceId, () => brain.readHeldRowVisibility({ sourceId, slug, policy }));
};
export const readHeldConfigValue: Member<'readHeldConfigValue'> = (brain, name) => call('readHeldConfigValue', undefined, () => brain.readHeldConfigValue(name));
/** `opts.timeoutMs` ends a read on the server; the store reads a snapshot that cannot stall, so it changes nothing. */
export const readHeldPageLocation: Member<'readHeldPageLocation'> = (brain, sourceId, slug) => call('readHeldPageLocation', sourceId, () => brain.readHeldPageLocation({ sourceId, slug }));
export const readHeldVersionsEdited: Member<'readHeldVersionsEdited'> = (brain, requestId) => call('readHeldVersionsEdited', undefined, () => brain.readHeldVersionsEdited(requestId));
export const listClaimConflictPairs: Member<'listClaimConflictPairs'> = (brain, sourceId, auditSources, cap) =>
  call('listClaimConflictPairs', sourceId, () => brain.listClaimConflictPairs({ sourceId, auditSources, cap }));
export const countClaimConflictPairs: Member<'countClaimConflictPairs'> = (brain, sourceId, auditSources) =>
  call('countClaimConflictPairs', sourceId, () => brain.countClaimConflictPairs({ sourceId, auditSources }));
/** The store's unarchived-source list is in byte order of the id, as `ORDER BY id COLLATE "C"` is. */
export const listUnarchivedSourceRows: Member<'listUnarchivedSourceRows'> = brain => call('listUnarchivedSourceRows', undefined, () => brain.listActiveSourceIds());
export const listAllUnarchivedSourceIds: Member<'listAllUnarchivedSourceIds'> = brain => call('listAllUnarchivedSourceIds', undefined, () => brain.listActiveSourceIds());
export const readLiveFactEntityPage: Member<'readLiveFactEntityPage'> = async (brain, sourceId, slug, excludePrivate) => {
  const policy = excludePrivate ? storePageTextPolicy('readLiveFactEntityPage', () => remoteReadFloorSql('p')) : undefined;
  await refuseUnmodelledLineage(brain, 'readLiveFactEntityPage', policy);
  return call('readLiveFactEntityPage', sourceId, () => brain.readLiveFactEntityPage({ sourceId, slug, policy }));
};
export const listContestedProposalPairs: Member<'listContestedProposalPairs'> = async (brain, ids, policy) => {
  const member = 'listContestedProposalPairs';
  const excludePrivate = await storePrivacyPolicy(brain, member, policy.excludePrivate, () => privateFactFilterForCaller('facts'), { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, excludePrivate);
  return call(member, undefined, () => brain.listContestedProposalPairs({
    ids, remote: policy.remote, excludePrivate, minTrust: policy.eligibility?.floor || null, suppressFlagged: policy.eligibility?.suppressFlagged === true,
  })) as never;
};
export const listFactSourcePages: Member<'listFactSourcePages'> = async (brain, ids) => {
  if (!ids.length) return [];
  safeIds('listFactSourcePages', ids);
  return call('listFactSourcePages', undefined, () => brain.listFactSourcePages([...ids]));
};
export const listTypedClaimFactsAtPages: Member<'listTypedClaimFactsAtPages'> = async (brain, pageSlugs, entitySlugs) =>
  dated(await call('listTypedClaimFactsAtPages', undefined, () => brain.listTypedClaimFactsAtPages([...pageSlugs], [...entitySlugs])), ['valid_from']);
export const listFactHoldingRefs: Member<'listFactHoldingRefs'> = async (brain, ids) => {
  if (!ids.length) return [];
  safeIds('listFactHoldingRefs', ids);
  return call('listFactHoldingRefs', undefined, () => brain.listFactHoldingRefs([...ids]));
};
export const readFactWrittenDates: Member<'readFactWrittenDates'> = async (brain, ids) => {
  if (!ids.length) return [];
  safeIds('readFactWrittenDates', ids);
  return call('readFactWrittenDates', undefined, () => brain.readFactWrittenDates([...ids]));
};
/** `pageReadFilter(.., live = true)`: the page privacy policy, the trust floor and flag suppression; the scope's sources are not read. */
export const listReadablePageSlugs: Member<'listReadablePageSlugs'> = async (brain, sourceId, slugs, scope, limit) => {
  const member = 'listReadablePageSlugs';
  const excludePrivate = (await storePagePolicy(brain, member, scope.excludePrivate, { callerReaders: true })) ?? null;
  await refuseUnmodelledLineage(brain, member, excludePrivate ?? undefined);
  const wire = { excludePrivate, minTrust: scope.minTrust || null, suppressFlagged: scope.suppressFlagged === true };
  return call(member, sourceId, () => brain.listReadablePageSlugs({ sourceId, slugs: [...slugs], scope: wire, limit }));
};
/** Byte order of the source id, which is `ORDER BY source_id` on a C-collated database ("byte-order on non-C Postgres"). */
export const listSlugHolderSourceIds: Member<'listSlugHolderSourceIds'> = async (brain, slug) =>
  (await call('listSlugHolderSourceIds', undefined, () => brain.listLiveSlugSourceIds(slug))) as string[];
const EXISTING_FACT_DATES = ['expired_at', 'valid_from', 'valid_until'] as const;
export const listExistingPageFacts: Member<'listExistingPageFacts'> = async (brain, sourceId, slug) =>
  dated(await call('listExistingPageFacts', sourceId, () => brain.listFactsForPage({ sourceId, slug })), EXISTING_FACT_DATES);
/** `id = ANY($1::int[])` refuses a value outside int4 with a database error; the store answers only ids it can name, so a caller's out-of-range id is refused here. */
export const listPageDateFields: Member<'listPageDateFields'> = async (brain, ids) => {
  if (!ids.every(id => Number.isInteger(id) && id >= -2147483648 && id <= 2147483647)) refuseMember('listPageDateFields', 'a page id outside the integer range');
  return call('listPageDateFields', undefined, () => brain.readPageDateFieldsByIds([...ids]));
};
/** The page read scope the store applies for `pageReadFilter(.., live = true)`: its sources (the list wins over the single id), the privacy policy, the trust floor and flag suppression. */
async function pageScopeWire(brain: Parameters<typeof storePagePolicy>[0], member: string, scope: PageReadScope | undefined) {
  const excludePrivate = (await storePagePolicy(brain, member, scope?.excludePrivate, { callerReaders: true })) ?? null;
  await refuseUnmodelledLineage(brain, member, excludePrivate ?? undefined);
  const listed = scope?.sourceIds?.length ? scope.sourceIds : null;
  return { sourceIds: listed, sourceId: listed ? null : scope?.sourceId || null, excludePrivate, minTrust: scope?.minTrust || null, suppressFlagged: scope?.suppressFlagged === true };
}
export const listAdmittedPageDateFields: Member<'listAdmittedPageDateFields'> = async (brain, refs, scope) => {
  const member = 'listAdmittedPageDateFields';
  const wire = await pageScopeWire(brain, member, scope);
  return call(member, undefined, () => brain.readAdmittedPageDateFields(refs.map(r => ({ source_id: r.source_id, slug: r.slug })), wire));
};
/** Two store reads (the live pages of any source with the slugs, then the scope's admission of them): the SQL is one statement over the same two filters. */
export const listReadableEntityPages: Member<'listReadableEntityPages'> = async (brain, slugs, scope) => {
  const member = 'listReadableEntityPages';
  const wire = await pageScopeWire(brain, member, scope);
  return call(member, undefined, async () => {
    const live = (await brain.listPageRefsForSlugs({ slugs: [...slugs] })) as Array<{ slug: string; source_id: string }>;
    if (live.length === 0) return [];
    const admitted = (await brain.readAdmittedPageRefs(live.map(r => ({ source_id: r.source_id, slug: r.slug })), wire)) as Array<{ slug: string; source_id: string }>;
    return admitted.map(r => ({ slug: r.slug, source_id: r.source_id }));
  });
};
export const listOversizedStaleFacts: Member<'listOversizedStaleFacts'> = (brain, opts) =>
  call('listOversizedStaleFacts', opts.sourceId, () => brain.listOversizedStaleFacts({
    ...(opts.sourceId === undefined ? {} : { sourceId: opts.sourceId }), model: opts.model, dims: opts.dims, maxTokens: opts.maxTokens }));
/** See the lockSourceShared note (facts-write-path.ts): the writer gate already serializes config writes; the read enters the native transaction view. */
export const lockFactEmbeddingConfig: Member<'lockFactEmbeddingConfig'> = async brain => {
  await call('lockFactEmbeddingConfig', undefined, () => brain.getConfig('embedding_disabled'));
};
