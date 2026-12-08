import type { BrainEngine } from '../../engine.ts';
import { refuseMember,storeCall,type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const deletePurgedPageTrustProposals: Member<'deletePurgedPageTrustProposals'> = (brain, sourceId, pageId, factIds, takeIds) =>
  storeCall({ member: 'deletePurgedPageTrustProposals', sourceId }, () => brain.deletePurgedPageTrustProposals(sourceId, pageId, [...factIds], [...takeIds]));

export const deletePurgedSlugStoreRows: Member<'deletePurgedSlugStoreRows'> = (brain, sourceId, slugs) =>
  storeCall({ member: 'deletePurgedSlugStoreRows', sourceId }, () => brain.deletePurgedSlugStoreRows(sourceId, [...slugs]));

export const deletePurgedSlugHolds: Member<'deletePurgedSlugHolds'> = (brain, sourceId, pages) => {
  if(pages.some(p=>p.id!=null)) refuseMember('deletePurgedSlugHolds','page-ID-bound purge semantics not yet ported in this slice');
  return storeCall({ member: 'deletePurgedSlugHolds', sourceId }, () => brain.deletePurgedSlugHolds(sourceId, pages.map(p => ({ slug: p.slug, deletedAt: p.deletedAt ?? null }))));
};

export const listPageSecretOccurrences: Member<'listPageSecretOccurrences'> = async () => [];

export const deletePurgedPageFacts: Member<'deletePurgedPageFacts'> = (brain, sourceId, slug) =>
  storeCall({ member: 'deletePurgedPageFacts', sourceId }, () => brain.deletePurgedPageFacts(sourceId, slug));
