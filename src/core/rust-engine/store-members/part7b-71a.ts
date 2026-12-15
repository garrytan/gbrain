/**
 * Part 7b (7.1 conversation facts): the Rust store adapters for the members in engine-members/part7b-71a.ts, over
 * rust/crates/gbrain-store/src/facts/{conversation,conversation_reads,relink,relink_writes}.rs. A fact id or id list the
 * store cannot read as the `bigint` the SQL arms bind (a fraction) refuses rather than guess at the SQL cast error.
 */
import type { Part7b71aMembers } from '../../engine-members/part7b-71a.ts';
import { RELINK_REASONS } from '../../facts/relink-reasons.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { refuseSeededFolderRules } from './private-provenance.ts';

type Member<K extends keyof Part7b71aMembers> = Part7b71aMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
const guarded = <T>(fn: () => Promise<T>): Promise<T> => { throwIfRequestAborted(); return fn(); };
const integer = (member: string, what: string, n: number): void => { if (!Number.isSafeInteger(n)) refuseMember(member, `a ${what} that is not a safe integer`); };
const REARMED_REASONS = Object.entries(RELINK_REASONS).filter(([, r]) => !r.memoized).map(([code]) => code);

export const countActiveConversationFacts: Member<'countActiveConversationFacts'> = (brain, sourceId, slug) =>
  guarded(() => storeCall({ member: 'countActiveConversationFacts', sourceId }, () => brain.countActiveConversationFacts({ sourceId, slug })));
export const countPageConversationFacts: Member<'countPageConversationFacts'> = (brain, sourceId, slug) =>
  guarded(() => storeCall({ member: 'countPageConversationFacts', sourceId }, () => brain.countPageConversationFacts({ sourceId, slug })));
export const countConversationWindowFacts: Member<'countConversationWindowFacts'> = (brain, sourceId, slug, key) =>
  guarded(() => storeCall({ member: 'countConversationWindowFacts', sourceId }, () => brain.countConversationWindowFacts({ sourceId, slug, key })));
export const countConversationFactsOutsideWindows: Member<'countConversationFactsOutsideWindows'> = (brain, sourceId, slug, keys) =>
  guarded(() => storeCall({ member: 'countConversationFactsOutsideWindows', sourceId }, () => brain.countConversationFactsOutsideWindows({ sourceId, slug, keys: [...keys] })));
export const readNewestConversationFactId: Member<'readNewestConversationFactId'> = (brain, sourceId, slug) =>
  guarded(() => storeCall({ member: 'readNewestConversationFactId', sourceId }, () => brain.readNewestConversationFactId({ sourceId, slug })));
export const listHeldFactSlots: Member<'listHeldFactSlots'> = (brain, sourceId, slug) =>
  guarded(() => storeCall({ member: 'listHeldFactSlots', sourceId }, async () => {
    const rows = await brain.listHeldFactSlots({ sourceId, slug }) as Array<{ entity_slug: string; dimension: string; value_hash: string; valid_from: string | null }>;
    return rows.map(r => ({ ...r, valid_from: r.valid_from == null ? null : new Date(r.valid_from) })) as Awaited<ReturnType<Part7b71aMembers['listHeldFactSlots']>>;
  }));
export const findSpentConversationRequest: Member<'findSpentConversationRequest'> = (brain, principalKind, principalId, requestId, digest) =>
  guarded(() => storeCall({ member: 'findSpentConversationRequest' }, () => brain.findSpentConversationRequest({ principalKind, principalId, requestId, digest })));
export const listConversationBatchRequests: Member<'listConversationBatchRequests'> = (brain, principalKind, principalId, sourceId, anchorSlug) =>
  guarded(() => storeCall({ member: 'listConversationBatchRequests', sourceId }, () => brain.listConversationBatchRequests({ principalKind, principalId, sourceId, anchorSlug })));
export const readStoredConversationEntry: Member<'readStoredConversationEntry'> = (brain, id, generation) =>
  guarded(() => storeCall({ member: 'readStoredConversationEntry' }, () => brain.readStoredConversationEntry({ id, generation })));
export const readPrincipalCounters: Member<'readPrincipalCounters'> = (brain, key) =>
  guarded(() => storeCall({ member: 'readPrincipalCounters' }, () => brain.readPrincipalCounters({ key })));
export const countConversationPagesToExtract: Member<'countConversationPagesToExtract'> = (brain, sourceId, pageTypes, force, excludeCron = false, allowJobs = []) =>
  guarded(() => storeCall({ member: 'countConversationPagesToExtract', sourceId }, () => brain.countConversationPagesToExtract({ sourceId, pageTypes, force, excludeCron, allowJobs: [...allowJobs] })));
export const listMergedEntityAliases: Member<'listMergedEntityAliases'> = (brain, sourceId, slugs) =>
  guarded(() => storeCall({ member: 'listMergedEntityAliases', sourceId }, () => brain.listMergedEntityAliases({ sourceId, slugs })));
/**
 * `folder_restricted` judges folder rules, which a seeded copy does not hold: it refuses, as isFolderRestricted does.
 * An empty slug list names no page, so SQL answers [] and no row can leave: that one input is served on a copy too.
 */
export const listEntityHintPages: Member<'listEntityHintPages'> = (brain, sourceId, slugs) =>
  guarded(async () => {
    if (slugs.length > 0) await refuseSeededFolderRules(brain, 'listEntityHintPages');
    return storeCall({ member: 'listEntityHintPages', sourceId }, () => brain.listEntityHintPages({ sourceId, slugs }));
  });
export const readRelinkSource: Member<'readRelinkSource'> = (brain, sourceId) =>
  guarded(() => storeCall({ member: 'readRelinkSource', sourceId }, () => brain.readRelinkSource({ sourceId })));
export const readConversationSlotValueHash: Member<'readConversationSlotValueHash'> = (brain, sourceId, entitySlug, dimension, validFrom) =>
  guarded(() => storeCall({ member: 'readConversationSlotValueHash', sourceId }, () =>
    brain.readConversationSlotValueHash({ sourceId, entitySlug, dimension, validFrom: new Date(validFrom).toISOString() })));
export const listPurgeTombstoneMatches: Member<'listPurgeTombstoneMatches'> = (brain, sourceId, claims) =>
  guarded(() => storeCall({ member: 'listPurgeTombstoneMatches', sourceId }, () => brain.listPurgeTombstoneMatches({
    sourceId, claims: { facts: [...claims.facts], visibilities: [...claims.visibilities], entitySlugs: [...claims.entitySlugs], sources: [...claims.sources],
      ...(claims.page ? { page: { slug: claims.page.slug, validFroms: [...claims.page.validFroms] } } : {}) } })));
export const findSameClaimFenceRow: Member<'findSameClaimFenceRow'> = (brain, sourceId, slug, fact, source) =>
  guarded(() => storeCall({ member: 'findSameClaimFenceRow', sourceId }, () => brain.findSameClaimFenceRow({ sourceId, slug, fact, source })));
export const findOntologyTwin: Member<'findOntologyTwin'> = (brain, sourceId, slug, factId) => {
  integer('findOntologyTwin', 'fact id', factId);
  return guarded(() => storeCall({ member: 'findOntologyTwin', sourceId }, () => brain.findOntologyTwin({ sourceId, slug, factId })));
};
export const listUnbackedConversationRows: Member<'listUnbackedConversationRows'> = (brain, sourceId, slugs) =>
  guarded(() => storeCall({ member: 'listUnbackedConversationRows', sourceId }, () => brain.listUnbackedConversationRows({ sourceId, slugs })));
export const listUnlinkedConversationRows: Member<'listUnlinkedConversationRows'> = (brain, sourceId, slugs) =>
  guarded(() => storeCall({ member: 'listUnlinkedConversationRows', sourceId }, () => brain.listUnlinkedConversationRows({ sourceId, slugs })));
export const listClearedRelinkedFacts: Member<'listClearedRelinkedFacts'> = (brain, sourceId, slug, opts) =>
  guarded(() => storeCall({ member: 'listClearedRelinkedFacts', sourceId }, () => brain.listClearedRelinkedFacts({ sourceId, slug, candidates: [...opts.candidates],
    ...(opts.activeScope ? { activeScope: opts.activeScope.kind === 'windows'
      ? { kind: 'windows', replace: [...opts.activeScope.replace], live: opts.activeScope.live ? [...opts.activeScope.live] : null } : { kind: opts.activeScope.kind } } : {}) })));
export const countEmbeddedFactsAmong: Member<'countEmbeddedFactsAmong'> = (brain, sourceId, ids) => {
  for (const id of ids) integer('countEmbeddedFactsAmong', 'fact id', id);
  return guarded(() => storeCall({ member: 'countEmbeddedFactsAmong', sourceId }, () => brain.countEmbeddedFactsAmong({ sourceId, ids })));
};
export const listConversationRelinkPages: Member<'listConversationRelinkPages'> = (brain, sourceId, q) =>
  guarded(() => storeCall({ member: 'listConversationRelinkPages', sourceId }, () =>
    brain.listConversationRelinkPages(sourceId, { limit: q.limit, unbacked: q.unbacked, skipTried: q.skipTried, rearmedReasons: REARMED_REASONS })));

export const readReextractOutcomeRow: Member<'readReextractOutcomeRow'> = (brain, sourceId, slug) =>
  guarded(async () => {
    const row = (await storeCall({ member: 'readReextractOutcomeRow', sourceId }, () => brain.readReextractOutcomeRow({ sourceId, slug }))) as Awaited<ReturnType<Part7b71aMembers['readReextractOutcomeRow']>>;
    return row && withDates(row, ['effective_date']);
  });
/** The store keeps the `fact_relink_attempts` table on every brain (rust/crates/gbrain-store/src/facts/relink.rs). */
export const factRelinkAttemptsTableExists: Member<'factRelinkAttemptsTableExists'> = async (brain) => {
  throwIfRequestAborted();
  await storeCall({ member: 'factRelinkAttemptsTableExists' }, () => brain.pingStoreWith([], false));
  return true;
};
export const upsertFactRelinkAttempt: Member<'upsertFactRelinkAttempt'> = (brain, sourceId, a, opts = {}) => {
  integer('upsertFactRelinkAttempt', 'fact id', a.factId);
  return guarded(() => storeCall({ member: 'upsertFactRelinkAttempt', sourceId }, async () => {
    await brain.upsertFactRelinkAttempt(sourceId, { factId: a.factId, outcome: a.outcome, reason: a.reason, tier: a.tier, model: a.model, targetSlug: a.targetSlug, runId: a.runId },
      { keepModelAndRun: opts.keepModelAndRun === true });
  }));
};
export const listFactRelinkOutcomes: Member<'listFactRelinkOutcomes'> = (brain, sourceId, factIds, outcomes) => {
  for (const id of factIds) integer('listFactRelinkOutcomes', 'fact id', id);
  return guarded(() => storeCall({ member: 'listFactRelinkOutcomes', sourceId }, () => brain.listFactRelinkOutcomes(sourceId, factIds, outcomes)));
};
export const deleteFactRelinkMemos: Member<'deleteFactRelinkMemos'> = (brain, sourceId, tier, targetSlug) =>
  guarded(() => storeCall({ member: 'deleteFactRelinkMemos', sourceId }, async () => { await brain.deleteFactRelinkMemos(sourceId, tier, targetSlug); }));
export const readFactContext: Member<'readFactContext'> = (brain, sourceId, id) => {
  integer('readFactContext', 'fact id', id);
  return guarded(() => storeCall({ member: 'readFactContext', sourceId }, () => brain.readFactContext({ sourceId, id })));
};
