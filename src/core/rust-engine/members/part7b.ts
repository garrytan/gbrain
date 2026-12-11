/** The part 7b members (engine-members/part7b-*.ts). Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const PART7B_MEMBERS = {
  // part7b-71a
  // part7b-71b
  // part7b-72
  // part7b-7375
  // part7b-74
  // part7b-74-a1
  listAgentSessionTakeCandidates: 'implemented',
  listCapturedFactsForClassification: 'implemented',
  listExpiredFactIds: 'implemented',
  listFenceRewriteRows: 'implemented',
  listInactiveTakeIds: 'implemented',
  listOtherAttributedFactIds: 'implemented',
  listSessionFactTwins: 'implemented',
  listSessionFactsForClassification: 'implemented',
  listSettledSessionFacts: 'implemented',
  readEntityRehomeState: 'implemented',
  listPagelessEntityFacts: 'implemented',
  readRepairBrainId: 'implemented',
  // part7b-74-a2
  listDuplicateFactRows: 'implemented',
  listExtractorFactsForClassification: 'implemented',
  listFactsOnValidDay: 'implemented',
  listUnwithdrawnFacts: 'implemented',
  listOntologyFactCandidates: 'implemented',
  readLivePageByPath: 'implemented',
  hasDatabaseOnlyClaim: 'implemented',
  readSourceCloneRow: 'implemented',
  listLiveDuplicateRows: 'implemented',
  listCommittedRestorePages: 'implemented',
  readFactRestorePage: 'implemented',
  // part7b-74-b
  countLabelFacts: 'implemented',
  listLabelFactCandidates: 'implemented',
  listSegmentedLabelPages: 'implemented',
  hasActiveAuditMarker: 'implemented',
  listRedactedFactCandidates: 'implemented',
  listProjectedFenceRows: 'implemented',
  listUnexpiredFactIds: 'implemented',
  readMaxFactRowNum: 'implemented',
  lockFactRows: 'implemented',
  expireFactWithNote: 'implemented',
  expirePageFactsBySource: 'implemented',
  restoreRedactedFactTexts: 'implemented',
  // part7b-74-c1
  readGenerationItemsByIds: 'persistence_journal',
  listUnmatchedGenerationRows: 'persistence_journal',
  listRestorableGenerationRows: 'persistence_journal',
  readHeldGenerationProposal: 'persistence_journal',
  readOldestSyncHoldAt: 'persistence_journal',
  readLastFinishedJobAt: 'minion_queue',
  // part7b-74-c2
  readRepairBusyRows: 'implemented',
  readReindexSpendInputs: 'implemented',
  listFactRowsByIds: 'implemented',
  // part7b-76
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
