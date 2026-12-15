/** The takes and trust tier reads, decide family, code traversal and belief ledger members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const LEDGER_MEMBERS = {
  logMcpRequest: 'telemetry',
  // The extract receipt write's page reads and the extract_rollup_7d day upsert (engine-sql/extract-bookkeeping.ts).
  readExtractReceiptSlot: 'pages',
  readExtractReceiptSeal: 'pages',
  upsertExtractRollupDay: 'pages',
  // The write-time chronicle decision's ledger rows and judge reservations (engine-sql/chronicle-ledger.ts) and the
  // chronicle executor's statements (engine-sql/chronicle-executor.ts), served from the store's chronicle rows.
  upsertChronicleRow: 'telemetry',
  readChronicleRow: 'telemetry',
  hasPendingAutoChronicleRow: 'telemetry',
  countRecentChronicleReservations: 'telemetry',
  reserveChronicleJudgeSlot: 'telemetry',
  pruneChronicleReservations: 'telemetry',
  chronicleStore: 'telemetry',
  readSourceLocalPath: 'sources',
  readOpCheckpointDoc: 'takes',
  listGuardedTakeRows: 'takes',
  writeFenceTakeResolutions: 'takes',
  clearChangedTakeResolutions: 'takes',
  listPageTakeRowNums: 'takes',
  hasFenceAbsentHold: 'takes',
  deleteTakesByIds: 'takes',
  listTakeIdsLeavingFence: 'takes',
  pageHasFrontmatterKey: 'pages',
  readPageTierRows: 'pages',
  readPageTierRef: 'pages',
  deletePurgedSlugHolds: 'pages',
  listPageSecretOccurrences: 'pages',
  deletePurgedSlugStoreRows: 'pages',
  listQuotedTakeRows: 'takes',
  readFactWithdrawalClaim: 'facts',
  planFactPurgeTakes: 'takes',
  readSourceWriteRow: 'sources',
  readBeliefTombstones: 'belief_ledger',
  readLegacyClaimFingerprints: 'belief_ledger',
  readBeliefRedactions: 'belief_ledger',
  registerPurgeRedaction: 'belief_ledger',
  releasePurgeRedactionsForField: 'belief_ledger',
  listDerivedStreamSlugs: 'belief_ledger',
  listMissingPreimages: 'belief_ledger',
  redactPurgedBeliefKeys: 'belief_ledger',
  listBeliefCarrierEvents: 'belief_ledger',
  readBeliefEventValue: 'belief_ledger',
  rewriteBeliefEventFields: 'belief_ledger',
  rechainBeliefPriorHash: 'belief_ledger',
  listBeliefQuotingRows: 'belief_ledger',
  listPageBeliefLifetimes: 'belief_ledger',
  listPagePurgeLiveClaims: 'belief_ledger',
  listPageVersionFenceBodies: 'belief_ledger',
  listLifetimeClaimEvents: 'belief_ledger',
  listPurgeCarrierVersions: 'belief_ledger',
  listKnownBeliefSubjectKeys: 'belief_ledger',

  readLivePageIdBySlug: 'pages',
  findTakeId: 'takes',
  findLiveTakeId: 'takes',
  // Decide family, group B: calibration profiles (the eval_capture capability serves the decide family's Z-tag records).
  getLatestCalibrationProfile: 'pages', // held: no Rust store member yet; served later as 'eval_capture'
  insertCalibrationProfile: 'pages', // held: no Rust store member yet; served later as 'eval_capture'
  purgeCalibrationProfilesByWave: 'pages', // held: no Rust store member yet; served later as 'eval_capture'

  // Group D (trust tier reads)
  listCorePageRows: 'pages',
  listTrustScanRows: 'pages', // held: no Rust store member yet; served later as 'facts'
  countUnscannedTrustRows: 'pages', // held: no Rust store member yet; served later as 'facts'
  readTrustScanCursor: 'pages', // held: no Rust store member yet; served later as 'facts'
  writeTrustScanCursor: 'pages', // held: no Rust store member yet; served later as 'facts'
  listClaimPendingSourceIds: 'pages', // held: no Rust store member yet; served later as 'facts'
  readTrustScanCeilings: 'pages', // held: no Rust store member yet; served later as 'facts'
  readBeliefHistoryRows: 'belief_ledger',
  listVisibleBeliefLifetimes: 'belief_ledger',
  insertBeliefEvents: 'belief_ledger',
  markBeliefCommits: 'belief_ledger',
  readOpenBeliefLifetimes: 'belief_ledger',
  endBeliefLifetime: 'belief_ledger',
  readBeliefStateRows: 'belief_ledger',
  readBeliefFactsById: 'belief_ledger',
  bumpSourcePurgeEpoch: 'pages', // held: no Rust store member yet; served later as 'facts'
  hasBeliefEvents: 'belief_ledger',
  listVersionTrustTiers: 'pages', // held: no Rust store member yet; served later as 'page_versions'
  listPageRefsByIds: 'pages',
  listPageTrustTiersByKey: 'pages',
  lockLivePagesByKey: 'pages',
  readPageTrustForFenceAppend: 'pages',
  findCrossEntityExactCandidates: 'facts',
  readFactEmbeddingForDuplicate: 'facts',
  findCrossEntitySemanticCandidates: 'facts',
  restorePageTrust: 'pages',
  readSourceIdAndPath: 'sources',
  listOtherSourcePaths: 'sources',
  insertPathSource: 'sources',
  attachSourceLocalPath: 'sources',
  readAddedSourceRow: 'sources',
  readClientOpUsageRows: 'telemetry',
  readSourceSyncAnchor: 'sources',
  readSourceAnchorPath: 'sources',
  setSourceAnchorPath: 'sources',
  listValidTimeIdentities: 'pages',
  pickValidTimeEdition: 'pages', // held: no Rust store member yet; served later as 'page_versions'
  listAmendmentsNotApplied: 'links',
  readPageVersionEdition: 'pages', // held: no Rust store member yet; served later as 'page_versions'
  readCursorEdition: 'pages', // held: no Rust store member yet; served later as 'page_versions'
  pageAwaitsRederive: 'pages',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
