import {RETRACTION} from '../../search/retraction-cues.ts';
import {privateFactFilterForReader,privateFactSources} from '../../search/private-visibility.ts';
import { grantedPrivateFactSql } from '../../access/member-facts.ts';
/** Entity relevance reads reuse the current privacy adapter; unsupported query arms refuse before storage reads. */
import type { BrainEngine } from '../../engine.ts';
import { getFtsLanguage } from '../../fts-language.ts';
import { escapeLikePattern } from '../../cjk.ts';
import { privateProvenanceFilterUnderPolicy } from '../../search/private-visibility.ts';
import { refuseUnmodelledLineage, storePrivacyPolicy } from './private-provenance.ts';
import { refuseMember,storeCall,type StoreMember } from './common.ts';
import { withDates } from '../store-codec.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listFactsForRelevance: Member<'listFactsForRelevance'> = async (brain,q) => {
  const member = 'listFactsForRelevance';
  if (Array.isArray(q.scope.sourceIds) && q.scope.sourceIds.length === 0) return [];
  if (q.arm === 'entity_ended') refuseMember(member,'the history arm reads a withdrawal ledger policy not yet ported');
  if (q.arm === 'keyword' && getFtsLanguage() !== 'english') refuseMember(member,'a non-English FTS configuration');
  if (q.vector && q.vector.type !== 'halfvec') refuseMember(member,'a vector-typed facts embedding column');
  if (q.scope.worldOnly) refuseMember(member,'the caller-dependent world-only widening not yet ported to this slice');
  const grep = q.filters?.grep?.trim();
  const excludePrivate=await storePrivacyPolicy(brain, member,q.scope.excludePrivate,() => privateProvenanceFilterUnderPolicy('facts'),{callerReaders:true});
  await refuseUnmodelledLineage(brain,member,excludePrivate);
  const pool = {
    sourceIds:[...new Set(q.scope.sourceIds?.length ? q.scope.sourceIds : [q.scope.sourceId ?? 'default'])],
    worldOnly:false,
    excludePrivate,
    minTrust:q.scope.minTrust || null,suppressFlagged:q.scope.suppressFlagged === true,
    ...(q.filters?.entities ? {entities:q.filters.entities.map(e => ({sourceId:e.sourceId,slug:e.slug}))} : {}),
    ...(q.filters?.sessionId ? {sessionId:q.filters.sessionId} : {}),
    ...(q.filters?.since ? {since:q.filters.since.toISOString(),...(q.filters.includeUndated ? {includeUndated:true} : {})} : {}),
    ...(grep ? {grep:`%${escapeLikePattern(grep)}%`} : {}),includeExpired:q.filters?.includeExpired === true,
  };
  const rows = await storeCall({member},() => brain.listFactsForRelevance({arm:q.arm,pool,
    ...(q.vector ? {vector:{literal:q.vector.literal,model:q.vector.model,dims:q.vector.dims}} : {}),
    terms:q.terms ?? '',...(q.entity ? {entity:{sourceId:q.entity.sourceId,slug:q.entity.slug}} : {}),limit:q.limit,
    ...(q.arm === 'keyword' ? {ftsConfig:'english'} : {}),
  })) as Array<Record<string,unknown>>;
  return rows.map(row => withDates(row,['valid_from','valid_until','created_at']) as unknown as Awaited<ReturnType<BrainEngine['listFactsForRelevance']>>[number]);
};

export const readEntityNewestFacts: Member<'readEntityNewestFacts'> = async (brain, q) => {
  const member = 'readEntityNewestFacts';
  if (q.remote && q.worldOnly && grantedPrivateFactSql('f') !== 'FALSE') refuseMember(member, 'visibility widened by a private-facts grant');
  // A local caller reads no visibility or private-provenance rule; a remote one reads privateFactFilterForReader('f').
  const excludePrivate = await storePrivacyPolicy(brain, member, q.remote, () => privateFactFilterForReader('facts'), { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, excludePrivate);
  const rows = await storeCall({ member, sourceId: q.sourceId }, () => brain.readEntityNewestFacts({
    sourceId: q.sourceId,
    slugs: q.slugs,
    excludePrivate,
    worldOnly: q.remote && q.worldOnly,
    minTrust: q.minTrust || null,
  })) as Array<Record<string, unknown>>;
  return rows.map(row => withDates(row, ['created_at']) as unknown as Awaited<ReturnType<BrainEngine['readEntityNewestFacts']>>[number]);
};

export const countUncomparableFacts:Member<'countUncomparableFacts'>=async(brain,q)=>{const member='countUncomparableFacts';if(Array.isArray(q.scope.sourceIds)&&q.scope.sourceIds.length===0)return [];if(q.scope.worldOnly)refuseMember(member,'world-only policy not yet ported in this slice');const grep=q.filters?.grep?.trim();const excludePrivate=await storePrivacyPolicy(brain, member,q.scope.excludePrivate,()=>privateProvenanceFilterUnderPolicy('facts'),{callerReaders:true});await refuseUnmodelledLineage(brain,member,excludePrivate);const pool={sourceIds:[...new Set(q.scope.sourceIds?.length?q.scope.sourceIds:[q.scope.sourceId??'default'])],worldOnly:false,excludePrivate,minTrust:q.scope.minTrust||null,suppressFlagged:q.scope.suppressFlagged===true,...(q.filters?.entities?{entities:q.filters.entities.map(e=>({sourceId:e.sourceId,slug:e.slug}))}:{}),...(q.filters?.sessionId?{sessionId:q.filters.sessionId}:{}),...(q.filters?.since?{since:q.filters.since.toISOString(),...(q.filters.includeUndated?{includeUndated:true}:{})}:{}),...(grep?{grep:`%${escapeLikePattern(grep)}%`}:{}),includeExpired:q.filters?.includeExpired===true};return storeCall({member},()=>brain.countUncomparableFacts({pool,dims:q.dims,model:q.model,declared:q.declared}));};


export const listFactQuotedPageMatches: Member<'listFactQuotedPageMatches'> = async (brain, q) => {
  if (!q.ids.length) return [];
  const rows: Awaited<ReturnType<BrainEngine['listFactQuotedPageMatches']>> = await storeCall({ member: 'listFactQuotedPageMatches' }, () => brain.listFactQuotedPageMatches({
    ids: [...new Set(q.ids.map(Number))], pageTypes: [...q.pageTypes], backstop: q.backstop.map(([source, prefix]) => [source, prefix]) }));
  return rows.map(r => ({ id: Number(r.id), page_id: Number(r.page_id), source_id: r.source_id, slug: r.slug, type: r.type, changed: r.changed === true }));
};

const SAVED_MATCH_CUE=String.raw`\m(correction|${RETRACTION})\M`;
/**
 * Whether the caller's private-facts grant admits any fact of `sources`. grantedPrivateFactSql
 * (access/member-facts.ts) admits only a private fact whose source_id is one of privateFactSources(), so with no such
 * source among the scanned ones it admits nothing there, and the SQL world-only rule
 * (`f.visibility = 'world' OR grantedPrivateFactSql('f')`) is the store's `visibility = 'world'` exactly.
 */
const grantWidensSources=(sources:readonly string[]):boolean=>{const granted=new Set(privateFactSources());return sources.some(s=>granted.has(s));};
export const matchSavedFacts:Member<'matchSavedFacts'>=async(brain,q)=>{const member='matchSavedFacts';if(getFtsLanguage()!=='english')refuseMember(member,'a non-English FTS configuration');if(q.cue!==SAVED_MATCH_CUE)refuseMember(member,'an unsupported correction cue');if(q.worldOnly&&grantWidensSources(q.sources))refuseMember(member,'a world-only match that the caller\'s private-facts grant widens (grantedPrivateFactSql) is not ported: the store has no grant rule for this scan');const excludePrivate=await storePrivacyPolicy(brain, member,q.excludePrivate,()=>privateFactFilterForReader('facts'),{callerReaders:true});await refuseUnmodelledLineage(brain,member,excludePrivate);const rows=await storeCall({member},()=>brain.matchSavedFacts({sources:q.sources,terms:q.terms,pats:q.pats,supersede:q.supersede,excludePrivate,worldOnly:q.worldOnly,minTrust:q.minTrust||null,ftsConfig:'english'})) as Array<Record<string,unknown>>;return rows.map(row=>withDates(row,['at','created_at']) as unknown as Awaited<ReturnType<BrainEngine['matchSavedFacts']>>[number]);};
export const listLexicalContestCandidates: Member<'listLexicalContestCandidates'> = (brain, q) =>
  storeCall({ member: 'listLexicalContestCandidates', sourceId: q.sourceId }, () => brain.listLexicalContestCandidates({
    sourceId: q.sourceId, entitySlug: q.entitySlug, kind: q.kind, visibility: q.visibility, pageSlug: q.pageSlug ?? null, writer: q.writer }));
