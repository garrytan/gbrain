import type { BrainEngine } from '../../engine.ts';
import { escapeFenceCell } from '../../fence-shared.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;

export const purgeSubjectPageLive: Member<'purgeSubjectPageLive'> = (brain, sourceId, slug) =>
  storeCall({ member: 'purgeSubjectPageLive' }, () => brain.hasLivePageSlug({ sourceId, slug }));

export const listPurgePagesById: Member<'listPurgePagesById'> = (brain, sourceId, pageIds) =>
  storeCall({ member: 'listPurgePagesById' }, () => brain.readPurgeTakePages({ sourceId, pageIds: [...pageIds] }));

export const listStagingsHoldingClaim: Member<'listStagingsHoldingClaim'> = (brain, sourceId, claim) =>
  storeCall({ member: 'listStagingsHoldingClaim' }, () => brain.listStagingsHoldingClaim({
    sourceId, claimLower: claim.toLowerCase(), claim, cellLower: escapeFenceCell(claim).toLowerCase() }));

export const listStagingPartEdges: Member<'listStagingPartEdges'> = async () =>
  refuseMember('listStagingPartEdges', 'staging part edges, which the store does not retain');

export const listPurgeMatchCandidates: Member<'listPurgeMatchCandidates'> = (brain, sourceId, text) =>
  storeCall({ member: 'listPurgeMatchCandidates' }, () => brain.matchPurgeCandidates({ sourceId, text }));

export const listRequestsCarryingClaim: Member<'listRequestsCarryingClaim'> = (brain, q) =>
  storeCall({ member: 'listRequestsCarryingClaim' }, () => brain.listRequestsCarryingClaim({
    sourceId: q.sourceId, claimLower: q.claimLower, claimJson: q.claimJson, reason: q.reason, limit: q.limit }));

export const listDerivationClaimForms: Member<'listDerivationClaimForms'> = async (brain, claims) => {
  const list = [...new Set(claims.filter(Boolean))];
  if (!list.length) return [];
  return await storeCall({ member: 'listDerivationClaimForms' }, () => brain.listDerivationClaimForms({ claims: list })) as string[];
};
