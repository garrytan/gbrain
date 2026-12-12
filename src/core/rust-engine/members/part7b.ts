/** The part 7b members (engine-members/part7b-*.ts). Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const PART7B_MEMBERS = {
  // part7b-71a
  // part7b-71b
  // part7b-72
  countRelinkCandidates: 'implemented',
  countSegmentedFencePages: 'implemented',
  countSegmentedVersionsOfPage: 'implemented',
  countUnfencedFactGroups: 'implemented',
  hasActiveFactText: 'implemented',
  hasBodylessPageVersion: 'implemented',
  hasTakeClaim: 'implemented',
  listCaptureDuplicateCandidates: 'implemented',
  listFactsFromQuotedPages: 'implemented',
  listFenceFactRowNums: 'implemented',
  listFenceRowClaims: 'implemented',
  listFenceVersionBodies: 'implemented',
  listHeldFenceFactRows: 'implemented',
  listHeldHomeRows: 'implemented',
  listInlineVersionTexts: 'implemented',
  listLiveEntityPages: 'implemented',
  listLivePersonTitles: 'implemented',
  listOrphanedFenceHoldRows: 'implemented',
  listOrphanedFenceRows: 'implemented',
  listPageAliasNames: 'implemented',
  listPageStates: 'implemented',
  listRecordedFenceItemKeys: 'implemented',
  listRelinkCandidateRows: 'implemented',
  listRetiredFenceItems: 'implemented',
  listTakeRowNums: 'implemented',
  listUnfencedFactRows: 'implemented',
  readFactCacheWatermark: 'implemented',
  readFactEntitySlugById: 'implemented',
  readPageKind: 'implemented',
  readPageVersion: 'implemented',
  readProposalTargetRevision: 'implemented',
  readFactTrustTier: 'implemented',
  readFenceHoldFiles: 'implemented',
  readFenceOriginGone: 'implemented',
  readLiveFactRowTier: 'implemented',
  readReviewAcceptedMark: 'implemented',
  readRowTrustTier: 'implemented',
  readSupersessionReplacement: 'implemented',
  readTakeRowTierByClaim: 'implemented',
  readTrustGeneration: 'implemented',
  readWithdrawalAnchor: 'implemented',
  // part7b-7375
  // part7b-74
  // part7b-76
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
