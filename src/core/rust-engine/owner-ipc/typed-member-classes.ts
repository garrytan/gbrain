/**
 * Where the Rust store's typed members sit in the owner socket's confirming-read table (confirming-reads.ts). A member
 * the store serves is forwarded to the owner like any other, so each one is either a member that only reads or a write
 * with the read that tells whether it committed; test/rust-owner-ipc-confirming-reads.test.ts fails for a forwarded
 * member that is neither. A new typed member is added here, never left out: an unlisted one counts as a write with no
 * confirming read.
 *
 * A member is a read only when the code it runs changes nothing: its engine-sql function and the helpers it calls, and for a
 * member the Rust store serves, the store function (a `self.write` there is a write). Its name does not decide it: readJobInbox
 * marks messages read, selectFactsReconcileDrain settles due pages, and listOriginClaims takes advisory locks, so they are listed
 * below as writes. A lookup that only takes row locks (`SELECT ... FOR UPDATE`) writes nothing and stays a read.
 *
 * The reads are local-only: a remote caller sends the reads of routes.ts OWNER_IPC_REMOTE_READS and no others, so a
 * typed read reaches a remote caller only by being added there.
 */

/** Typed members that only read (lookups, counts, listings, probes, and the planning reads of a purge or a relink). */
export const OWNER_IPC_TYPED_READS: readonly string[] = [ 'listSourceCheckpointRecords', 'readRemirrorEffects', 'readTopologyChangeDigest', 'listLiveSlugSourceIds', 'resolveChainAnchorRows', 'computeFactFingerprints', 'countOutstandingBySource', 'hasClaimableWrite', 'hasCoveringFactWithdrawal', 'hasSegmentStorage', 'listActiveFactsForEntity', 'listCompactableReceipts', 'listCoveredSources',
  'listFenceHoldRows', 'listFenceRetireCandidates',
  'listHostConsumerRows', 'listLivePageTitles', 'listOverdueHeldWrites', 'listOwnerRecoveryHeads', 'listPagesForPurgeRewrite', 'listPurgeMatchCandidates', 'listPurgePagesById', 'listPurgeVersionBodies', 'hasSharedSkillPack',
  'listSourceLastCommits', 'listStagingPartEdges',
  'listStagingsHoldingClaim', 'listUnattributedFacts', 'listWantedPages', 'listWriteRequestRows', 'nextLivePageAfter',
  'planFactPurgeIds', 'planFactPurgeTakes', 'probeIdleWork', 'purgeSubjectPageLive', 'readCallerPageAccess', 'readCurrentWriteTrust',
  'readDatabaseClock',
  'readFactActivity', 'readFactSubject', 'readLatestVersionId', 'readPageHiddenFromCaller', 'readPageWorldVisible', 'readReceiptBudget', 'readSegmentedPageHead', 'readSourceWriteRow', 'readTopologyChange', 'readWriteRequestProgress',
  'scanExactBatch', 'selectClaimableLaneHead', 'selectClaimableWrite', 'listRequestsCarryingClaim', 'listWriteRequestsByRequestIds',
  'readBeliefRedactions', 'readBeliefTombstones', 'readLegacyClaimFingerprints', 'readOpCheckpointRecord', 'countGitHolds',
  'countHeldBehindImport', 'hasDeferralRoom',
  'listTopologyRecoveries', 'readAdmittedWriteRequests', 'readGitHoldCodeCountRows', 'readGitHoldListingRows',
  'readGitHoldRecords', 'readGitHoldReportInputs', 'readGitHoldRetryRequest', 'readGitHoldRow',
  'readGitImageHoldCountRows', 'readLiveSyncPassRows', 'readOpCheckpointRecords', 'readPageSizeRows', 'readRefreshTiming',
  'readSourceCheckoutRoot', 'readSyncAdmissionEffects', 'readSyncConversionRows', 'readSyncPassRow', 'readUnembeddedPageSummary',
  'readWorktreeAdmission', 'readWriteWatermarkRow',
  'listFactIdsBySourcePrefix', 'listHeldGenerationRows', 'readFactPreimages', 'readGenerationRestored', 'readLiveGenerationRow', 'listCapacityCounters', 'listDerivedOriginParks', 'listFenceCandidateRecords', 'listFenceCensusPagesById', 'listFenceCensusPagesUpdated',
  'listFenceCensusSources', 'listLiveFencePageIds', 'readRequestIndexStates', 'readFencePassHorizon', 'readFenceScanRecord', 'readFenceTrendRecords', 'readPrivateOnlySlugs',
  'readSyncAdmissionSettingRow', 'listDerivationClaimForms', 'listRequestsForSlugs',
  'lockSourceForUpdate', 'readDerivationPurgeState', 'readEffectBytes', 'readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows', 'readJournalCeiling', 'readOpenPassWork',
  'relationExists', 'sweepJournalChunk',
  'listRevivalPages',
  // The belief-ledger half of a purge (engine-sql/belief-purge-ledger.ts; trust/belief_purge_ledger.rs, `self.read` only): plain SELECTs.
  'listDerivedStreamSlugs', 'listMissingPreimages', 'listBeliefCarrierEvents', 'readBeliefEventValue', 'listBeliefQuotingRows', 'listPageBeliefLifetimes',
  'listPagePurgeLiveClaims', 'listPageVersionFenceBodies', 'listLifetimeClaimEvents', 'listPurgeCarrierVersions', 'listKnownBeliefSubjectKeys',
  // gbrain auth local-writer list (engine-sql/persistence-state.ts listLocalWriters; journal::list_local_writers only
  // `self.read`): a keyset SELECT with no credential hash. Local-only: it is not in routes.ts OWNER_IPC_REMOTE_READS,
  // because the writer list is administration output a remote caller never reads.
  'listLocalWriters',
];

const nothingSetting = 'nothing: the setting lasts only for the call, so running it again repeats no write';
const nothingCursor = 'nothing: the cursor lives only in the call\'s transaction, so running it again repeats no write';
const nothingPurge = 'nothing: the purge deletes only what is past the age cutoff, so running it again deletes no more than what is still stale';
const nothingRestamp = 'nothing: the restamp sets each page\'s folder rules to what the rules give, so running it again changes no page twice';
const nothingUpsert = 'nothing: the write is an upsert keyed by its source and content hash, so running it again repeats no write';
const nothingSecret = 'nothing: the secret is created only when the brain has none and a later call reads the same one, so running it again creates no second secret';
const nothingDigest = 'nothing: the store keeps no digest cache, so the write stores nothing and running it again repeats no write';
const nothingLock = 'nothing: the lock is released when the call ends, so running it again repeats no write';

/** Typed writes and the read that confirms each. */
export const OWNER_IPC_TYPED_CONFIRMING_READS: Readonly<Record<string, string>> = {
  // repair-rust batch 9: the re-mirror effect insert, the attempt store's compare-and-swap and the daily budget ledger writes
  insertRemirrorEffects: 'readRemirrorEffects for that request',
  insertOpCheckpointIfAbsent: 'readOpCheckpointRecord for that operation',
  upsertFenceTrendRunRecord: 'readOpCheckpointRecord for that operation',
  blankPurgeCoreEditNotices: 'probePurgeDerivations for that purge',
  deletePurgeOpenLoops: 'probePurgeDerivations for that purge',
  deletePurgeTrustProposals: 'probePurgeDerivations for that purge',
  deletePurgeWriteGateHolds: 'probePurgeDerivations for that purge',
  deletePurgeWriteGateReceipts: 'probePurgeDerivations for that purge',
  deletePurgedTakes: 'probePurgeDerivations for that purge',
  updatePageBodyForPurge: 'probePurgeDerivations for that purge', deletePurgedFacts: 'readFactActivity for that fact',
  expireFactAtDate: 'readFactActivity for that fact',
  expireFactSuperseded: 'readFactActivity for that fact',
  insertWithdrawalEffects: 'readRequestEffects for that request', stampEffectClaim: 'readRequestEffects for that request', insertSource: 'readSourceRow for that source',
  setLocalStatementTimeout: nothingSetting,
  cancelWriteRow: 'readWriteRequest for that request',
  expireStaleWriteClaims: 'readWriteRequest for that request',
  chargeTransientInterruption: 'readWriteRequest for that request', reclaimReleasedWrite: 'readWriteRequest for that request', stampLaneHeadClaim: 'readWriteRequest for that request',
  claimHousekeepingTurn: 'readReceiptBudget', completeHousekeepingTurn: 'readReceiptBudget', deletePurgedChunks: 'getChunks for that page',
  stampWorktreeHeartbeats: 'listHostConsumerRows',
  insertTopologyChange: 'readTopologyChange for that change', lockPurgeSource: nothingLock, stampVersionChangeReason: 'getVersions for that slug',
  holdPageEmbedding: 'readPageEmbeddingBudget for that page',
  writeOpCheckpointRecords: 'readOpCheckpointRecords for those fingerprints',
  writeSyncAdmissionStamp: 'readOpCheckpointRecords for that fingerprint',
  lockGitHoldSummary: 'countGitHolds for that source',
  adjustGitHoldSummary: 'countGitHolds for that source',
  writeGitHoldRow: 'readGitHoldRow for that path',
  replaceGitHoldRow: 'readGitHoldRow for that path',
  deleteGitHoldRow: 'readGitHoldRow for that path',
  writeSyncPassRow: 'readSyncPassRow for that source',
  completeSyncedRefresh: 'readRefreshTiming for that refresh',
  insertWriteRequestGroup: 'readWriteRequestsByRequestIds for those requests',
  redactWriteRequestRow: 'readWriteRequestById for that request id',
  releaseTerminalBytes: 'readCounterRows for that counter key',
  deletePurgedFeedbackRows: 'countPurgeProbe for that store (the store probes of the purge receipt)',
  deletePurgedNameStoreRows: 'countPurgeProbe for that store (the store probes of the purge receipt)',
  clearQueryCache: 'nothing: it empties a cache (or one source\'s rows of it) that fills again on use, so running it again removes nothing more',
  recordDerivationPurgeRow: 'readDerivationPurgeState for that purge request',
  continueDerivationSweep: 'readDerivationPurgeState for that purge request',
  clearTieHeldGenerationRows: 'listHeldGenerationRows for that source',
  expireFactRows: 'readFactPreimages for those fact ids (their expired_at)',
  lockGenerationKey: nothingLock,
  restoreFactPreimage: 'readFactPreimages for those fact ids',
  recordSyncConversion: 'readSyncConversionRows for that source',
  requestGitHoldRetry: 'readGitHoldRetryRequest for that source',
  registerPurgeRedaction: 'readBeliefRedactions',
  releasePurgeRedactionsForField: 'readBeliefRedactions',
  redactPurgedBeliefKeys: 'listBeliefEventsForPurgeProbe for that source',
  rewriteBeliefEventFields: 'readBeliefEventValue',
  rechainBeliefPriorHash: 'readBeliefEventValue for that subject\'s later events',
  advanceSyncCheckpoint: 'getSource for that source id',
  clearFenceCandidateParts: 'listFenceCandidateRecords for that page',
  persistenceUpkeepStore: 'a SELECT of the rows the call writes',
  runSyncStatement: 'a SELECT of the rows the call writes',
  revokeLocalWriterRow: 'readLocalWriterRow for that writer',
  upsertFenceCandidatePart: 'listFenceCandidateRecords for that page',
  writeFenceScanRecord: 'readFenceScanRecord for that scan',
  writerReleaseStore: 'a SELECT of the rows the call writes',
};
