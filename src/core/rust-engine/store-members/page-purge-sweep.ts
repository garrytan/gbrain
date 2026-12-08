import type { BrainEngine } from '../../engine.ts';
import { storeCall,type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const deletePurgedPageTrustProposals: Member<'deletePurgedPageTrustProposals'> = (brain, sourceId, pageId, factIds, takeIds) =>
  storeCall({ member: 'deletePurgedPageTrustProposals', sourceId }, () => brain.deletePurgedPageTrustProposals(sourceId, pageId, [...factIds], [...takeIds]));
