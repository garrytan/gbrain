/**
 * Group 5 facts members, search relevance and trust reads (src/core/engine-sql/facts-trust.ts), served from the facts store
 * (rust/crates/gbrain-store/src/facts/trust.rs and facts/saved_match.rs). A member not exported here refuses with
 * `engine_capability_missing`.
 *
 * Served: `listFactsForRelevance` (the keyword and entity arms, the `entity_ended`, `entity_dated` and `mentioned_dated` history
 * arms, which read the withdrawal ledger: rust/crates/gbrain-store/src/facts/relevance_history.rs, and the `unslotted_transition`
 * arm: facts/relevance_mentions.rs), `countUncomparableFacts`, `matchSavedFacts` and `countDerivedFactTaint`. The pool's trust floor and
 * flagged-fact suppression go to the store, which reads each fact's stamped `trust_tier` and its write-gate receipts. The
 * store answers the rest of the pool's read policy exactly when the world-only rule is the plain `world` one or a
 * widening the store models (fact-visibility.ts), the privacy policy is one the store models (private-provenance.ts),
 * the keyword arm runs in the `english` FTS configuration, and the facts embedding column is `halfvec` (the only column
 * type the store keeps).
 *
 * Served: `matchSavedFacts`, for the one correction cue saved-facts-match.ts sends, under the same rules (a widened
 * `worldOnly` visibility, a private-facts grant, refuses).
 * `listLexicalContestCandidates`, the keyless conflict slot's read of a remember, is served from
 * rust/crates/gbrain-store/src/facts/contest.rs. `listFactsFromQuotedPages` and `listOwnerTierFacts`, the quote reads of
 * search/transcript-quote.ts, are served from rust/crates/gbrain-store/src/facts/quote.rs: the holding page, a backstop's
 * named page or a recorded input page (`derivation_inputs`) marks a fact quoted.
 *
 * `listRestatedPrivateCopies` is served by facts-trust-reads.ts; `readFactForOwnerAction`, `listStandingPreferences` and
 * `countDerivedFactTaint` by facts-trust-owner.ts.
 *
 * `readEntityNewestFacts` (search/entity-facts.ts) is served under the same rules: a remote caller reads the private-provenance
 * policy, and a world-only one whose private-facts grant widens the visibility refuses.
 *
 * `matchHeadStems` stems with the store's `english` configuration; another FTS language refuses.
 */
import type { BrainEngine } from '../../engine.ts';
import { grantedPrivateFactSql } from '../../access/member-facts.ts';
import { privateFactFilterForReader } from '../../search/private-visibility.ts';
import { CORRECTION_CUE } from '../../search/saved-facts-match.ts';
import { refuseMember, storeCall, storeFtsConfig, type StoreMember } from './common.ts';
import { storePrivacyPolicy } from './private-provenance.ts';
import { poolArgs } from './fact-pool.ts';
import { withDates } from '../store-codec.ts';
import { assertOwnerTierFloor, type FactRelevanceQuery } from '../../engine-sql/facts-trust.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
type Row = Record<string, unknown>;

export const listFactsForRelevance: Member<'listFactsForRelevance'> = async (brain, q) => {
  const member = 'listFactsForRelevance';
  const ftsConfig = q.arm === 'keyword' ? storeFtsConfig(member, 'the keyword arm in FTS language')
    : q.arm === 'mentioned_dated' ? storeFtsConfig(member, 'the mentioned_dated arm in FTS language') : undefined;
  if (q.vector && q.vector.type !== 'halfvec') refuseMember(member, 'a vector-typed facts embedding column');
  const pool = poolArgs(member, q.scope, q.filters);
  const rows: Row[] = await storeCall({ member }, () => brain.listFactsForRelevance({
    arm: q.arm,
    pool,
    ...(q.vector ? { vector: { literal: q.vector.literal, model: q.vector.model, dims: q.vector.dims } } : {}),
    terms: q.terms ?? '',
    ...(q.entity ? { entity: { sourceId: q.entity.sourceId, slug: q.entity.slug } } : {}),
    ...((q.arm === 'entity_dated' || q.arm === 'mentioned_dated') && q.dated ? { dated: storeDated(q.dated) } : {}),
    ...(q.arm === 'mentioned_dated' && q.mentioned ? { mentioned: { excludeSlugs: [...q.mentioned.excludeSlugs], phrases: [...q.mentioned.phrases] } } : {}),
    ...(q.arm === 'unslotted_transition' && q.unslotted ? { unslotted: {
      entities: q.unslotted.entities.map(e => ({ sourceId: e.sourceId, slug: e.slug })),
      ...(q.unslotted.minValidFrom ? { minValidFrom: q.unslotted.minValidFrom } : {}),
    } } : {}),
    limit: q.limit,
    ...(ftsConfig ? { ftsConfig } : {}),
  }));
  return rows.map(row => withDates(row, ['valid_from', 'valid_until', 'created_at']) as unknown as Awaited<ReturnType<BrainEngine['listFactsForRelevance']>>[number]);
};

/** The `entity_dated` arm's keys, slot dimensions and inclusive day windows, as the store reads them (facts/relevance_history.rs `DatedArg`). */
function storeDated(d: NonNullable<FactRelevanceQuery['dated']>): Row {
  return {
    slugs: [...d.slugs],
    ...(d.allowedDimensions ? { allowedDimensions: [...d.allowedDimensions] } : {}),
    ...(d.targetWindows ? { targetWindows: d.targetWindows.map(w => ({ start: w.start, end: w.end })) } : {}),
  };
}

export const countUncomparableFacts: Member<'countUncomparableFacts'> = async (brain, q) => {
  const member = 'countUncomparableFacts';
  return storeCall({ member }, () => brain.countUncomparableFacts({
    pool: poolArgs(member, q.scope, q.filters),
    dims: q.dims,
    model: q.model,
    declared: q.declared,
  }));
};

/** The correction cue the store implements (facts/saved_match.rs `CUE_PHRASES`): saved-facts-match.ts CORRECTION_CUE. */
const STORE_CORRECTION_CUE = String.raw`\m(correction|retract(s|ed|ing|ion)?|disregard|scratch that|i misspoke|i was wrong|not what (i|we) (posted|said|wrote)|ignore (the|my|that|what))\M`;

export const matchSavedFacts: Member<'matchSavedFacts'> = async (brain, q) => {
  const member = 'matchSavedFacts';
  const ftsConfig = storeFtsConfig(member, 'FTS language');
  if (q.cue !== STORE_CORRECTION_CUE) refuseMember(member, 'a correction cue other than CORRECTION_CUE');
  if (q.worldOnly && grantedPrivateFactSql('f') !== 'FALSE') refuseMember(member, 'visibility widened by a private-facts grant');
  const rows: Row[] = await storeCall({ member }, () => brain.matchSavedFacts({
    sources: q.sources,
    terms: q.terms,
    pats: q.pats,
    supersede: q.supersede,
    // The SQL reads `privateFactFilterForReader('f', true)`; `true` only adds a plan hint (OFFSET 0).
    excludePrivate: storePrivacyPolicy(member, q.excludePrivate, () => privateFactFilterForReader('facts'), { callerReaders: true, fragment: 'for_reader' }),
    worldOnly: q.worldOnly,
    minTrust: q.minTrust || null,
    ftsConfig,
  }));
  return rows.map(row => withDates(row, ['at', 'created_at']) as unknown as Awaited<ReturnType<BrainEngine['matchSavedFacts']>>[number]);
};

export const listLexicalContestCandidates: Member<'listLexicalContestCandidates'> = (brain, q) =>
  storeCall({ member: 'listLexicalContestCandidates', sourceId: q.sourceId }, () => brain.listLexicalContestCandidates({
    sourceId: q.sourceId, entitySlug: q.entitySlug, kind: q.kind, visibility: q.visibility, pageSlug: q.pageSlug ?? null, writer: q.writer }));

export const listFactsFromQuotedPages: Member<'listFactsFromQuotedPages'> = (brain, q) =>
  storeCall({ member: 'listFactsFromQuotedPages' }, () => brain.listFactsFromQuotedPages({
    ids: [...new Set(q.ids.map(Number))], pageTypes: [...q.pageTypes], backstop: q.backstop.map(([source, prefix]) => [source, prefix]) }));

export const listFactQuotedPageMatches: Member<'listFactQuotedPageMatches'> = async (brain, q) => {
  if (!q.ids.length) return [];
  const rows: Awaited<ReturnType<BrainEngine['listFactQuotedPageMatches']>> = await storeCall({ member: 'listFactQuotedPageMatches' }, () => brain.listFactQuotedPageMatches({
    ids: [...new Set(q.ids.map(Number))], pageTypes: [...q.pageTypes], backstop: q.backstop.map(([source, prefix]) => [source, prefix]) }));
  return rows.map(r => ({ id: Number(r.id), page_id: Number(r.page_id), source_id: r.source_id, slug: r.slug, type: r.type, changed: r.changed === true }));
};

export const listOwnerTierFacts: Member<'listOwnerTierFacts'> = async (brain, q) => {
  if (!q.ids.length) return [];
  assertOwnerTierFloor(q.floor);
  return storeCall({ member: 'listOwnerTierFacts' }, () => brain.listOwnerTierFacts({ ids: [...new Set(q.ids.map(Number))], floor: q.floor }));
};

export const readEntityNewestFacts: Member<'readEntityNewestFacts'> = async (brain, q) => {
  const member = 'readEntityNewestFacts';
  if (q.remote && q.worldOnly && grantedPrivateFactSql('f') !== 'FALSE') refuseMember(member, 'visibility widened by a private-facts grant');
  const rows: Row[] = await storeCall({ member, sourceId: q.sourceId }, () => brain.readEntityNewestFacts({
    sourceId: q.sourceId,
    slugs: q.slugs,
    // A local caller reads no visibility or private-provenance rule; a remote one reads privateFactFilterForReader('f').
    excludePrivate: storePrivacyPolicy(member, q.remote, () => privateFactFilterForReader('facts'), { callerReaders: true, fragment: 'for_reader' }),
    worldOnly: q.remote && q.worldOnly,
    minTrust: q.minTrust || null,
  }));
  return rows.map(row => withDates(row, ['created_at']) as unknown as Awaited<ReturnType<BrainEngine['readEntityNewestFacts']>>[number]);
};

export const matchHeadStems: Member<'matchHeadStems'> = async (brain, heads, terms) => {
  const member = 'matchHeadStems';
  const ftsConfig = storeFtsConfig(member, 'FTS language');
  if (heads.length === 0) return [];
  const rows: Array<{ h: string; i: Array<number | string> }> = await storeCall({ member }, () => brain.matchHeadStems([...heads], [...terms], ftsConfig));
  return rows.map(row => ({ h: row.h, i: row.i.map(Number) }));
};
