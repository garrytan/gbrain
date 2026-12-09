/** Explicit part 7 losses until populated three-engine proof replaces each stop. */
import type { BrainEngine } from '../engine.ts';
import { capabilityMissing } from './errors.ts';

/** The owning slice names the loss in its PR text. This is not a waiver. */
export const PART7_SURFACE_STOPS = {
  countLabelFacts: '7.4',
  countPurgedPageFacts: '7.3',
  countUnfilledAttribution: '7.5',
  deriveAccessReaders: '7.5',
  hasTakeClaim: '7.2',
  insertImpactLogRow: '7.4',
  installFactEmbeddings: '7.1',
  listAcceptedTakeRemovals: '7.5',
  listAccessReaderDrift: '7.5',
  listAgentSessionTakeCandidates: '7.4',
  listCommittedRestorePages: '7.4',
  listFactsToRetireFromPage: '7.2',
  listFailedWriteRequests: '7.5',
  listInactiveTakeIds: '7.4',
  listLabelFactCandidates: '7.4',
  listLexicalContestCandidates: '7.2',
  listPageTruths: '7.5',
  listProvenAttributionTargets: '7.5',
  listPurgedPageFactCandidates: '7.3',
  listRestatedPrivateCopies: '7.2',
  listRestorableGenerationRows: '7.4',
  listRetiredFenceItems: '7.2',
  listSegmentedLabelPages: '7.4',
  listStaleFactEmbeddingBatch: '7.1',
  listTakePointers: '7.5',
  listTakeRowNums: '7.2',
  listTakeSupersedeReceipts: '7.5',
  listTakeSupersessionCandidates: '7.5',
  listUnmatchedGenerationRows: '7.4',
  listUnwithdrawnFacts: '7.4',
  lockSourceShared: '7.1',
  pruneHoldingPageVersions: '7.2',
  readArchivedVersionBody: '7.5',
  readClaimWithdrawal: '7.2',
  readContentReceiptBinding: '7.5',
  readFactVisibility: '7.2',
  readGenerationItemsByIds: '7.4',
  readHeldGenerationProposal: '7.4',
  readLivePageByPath: '7.4',
  readMemberPageWithdrawal: '7.2',
  readPendingWriteReceipt: '7.2',
  readPurgeReplaySchema: '7.3',
  readReindexSpendInputs: '7.4',
  readReplacementTarget: '7.2',
  readSourceDeleteImpact: '7.3',
  readStaleFactEmbeddingCensus: '7.1',
  readTakeRowTier: '7.5',
  readTakeRowTierByClaim: '7.2',
  readWithdrawalAnchor: '7.2',
  replayPagePurges: '7.3',
  restoreExtractorFact: '7.4',
  retireSessionTakes: '7.4',
  setPurgeEffectData: '7.3',
  setTakeSupersededBy: '7.5',
  writeReasonPurgeTombstones: '7.3',
} as const satisfies Partial<Record<keyof BrainEngine, string>>;

/** Install before callers receive an engine; refuse before opening a store or inspecting arguments. */
export function installPart7SurfaceStops(prototype: object): void {
  for (const member of Object.keys(PART7_SURFACE_STOPS)) {
    Object.defineProperty(prototype, member, {
      configurable: true, writable: true, enumerable: false,
      value: function part7SurfaceRefusal(): Promise<never> {
        return Promise.reject(capabilityMissing('raw_sql', member, 'none'));
      },
    });
  }
}
