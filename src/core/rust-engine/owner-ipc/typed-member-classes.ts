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
export const OWNER_IPC_TYPED_READS: readonly string[] = [ 'listSourceCheckpointRecords', 'listLiveSlugSourceIds', 'resolveChainAnchorRows', 'hasCoveringFactWithdrawal', 'isFactWithdrawn', 'listActiveFactsForEntity',
  'listFenceHoldRows', 'listFenceRetireCandidates', 'listOverdueHeldWrites',
  'listRekeyLosers', 'hasSharedSkillPack', 'listUnattributedFacts', 'listWantedPages', 'nextLivePageAfter', 'readRetrievalEvent', 'readCallerPageAccess', 'readCurrentWriteTrust',
  'readDatabaseClock',
  'readFactActivity', 'readLatestVersionId', 'readPageHiddenFromCaller', 'readPageWorldVisible', 'readReceiptBudget',
  'scanExactBatch', 'readBeliefTombstones', 'readLegacyClaimFingerprints', 'readOpCheckpointRecord', 'countGitHolds', 'readAdmittedWriteRequests', 'readGitHoldCodeCountRows', 'readGitHoldListingRows',
  'readGitHoldRecords', 'readGitHoldReportInputs', 'readGitHoldRetryRequest', 'readGitHoldRow',
  'readGitImageHoldCountRows', 'readLiveSyncPassRows', 'readOpCheckpointRecords', 'readPageSizeRows', 'readRefreshTiming', 'readSyncAdmissionEffects', 'readSyncConversionRows', 'readSyncPassRow',
  'listFactIdsBySourcePrefix', 'listHeldGenerationRows', 'readFactPreimages', 'readGenerationRestored', 'readLiveGenerationRow', 'isAccessStateUnreadable', 'listAccessMemberRows', 'listCapacityCounters', 'listDerivedOriginParks',
  'listFenceCensusSources', 'readRequestIndexStates', 'readPrivateOnlySlugs',
  'readSyncAdmissionSettingRow', 'listRequestsForSlugs',
  'lockSourceForUpdate', 'readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows', 'readOpenPassWork',
  'listRevivalPages',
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
  recordRenameAlias: 'listSlugAliases for the new slug',
  expireFactAtDate: 'readFactActivity for that fact',
  expireFactSuperseded: 'readFactActivity for that fact', stampEffectClaim: 'readRequestEffects for that request',
  moveFactWithdrawalSubject: 'isFactWithdrawn for that fact',
  setLocalStatementTimeout: nothingSetting,
  claimHousekeepingTurn: 'readReceiptBudget', completeHousekeepingTurn: 'readReceiptBudget',
  clearOntologySlots: 'listActiveFactsForEntity for that fact\'s entity',
  deleteRekeyLosers: 'listActiveFactsForEntity for that fact\'s entity',
  repointSupersededToKept: 'listActiveFactsForEntity for that fact\'s entity', stampVersionChangeReason: 'getVersions for that slug',
  holdPageEmbedding: 'readPageEmbeddingBudget for that page',
  writeOpCheckpointRecords: 'readOpCheckpointRecords for those fingerprints',
  insertRetrievalEvents: 'readRetrievalEvent for those events',
  writeSyncAdmissionStamp: 'readOpCheckpointRecords for that fingerprint',
  lockGitHoldSummary: 'countGitHolds for that source',
  adjustGitHoldSummary: 'countGitHolds for that source',
  writeGitHoldRow: 'readGitHoldRow for that path',
  replaceGitHoldRow: 'readGitHoldRow for that path',
  deleteGitHoldRow: 'readGitHoldRow for that path',
  writeSyncPassRow: 'readSyncPassRow for that source',
  releaseTerminalBytes: 'readCounterRows for that counter key',
  clearTieHeldGenerationRows: 'listHeldGenerationRows for that source',
  expireFactRows: 'readFactPreimages for those fact ids (their expired_at)',
  lockGenerationKey: nothingLock,
  restoreFactPreimage: 'readFactPreimages for those fact ids',
  recordSyncConversion: 'readSyncConversionRows for that source',
  requestGitHoldRetry: 'readGitHoldRetryRequest for that source',
  runSyncStatement: 'a SELECT of the rows the call writes',
};
