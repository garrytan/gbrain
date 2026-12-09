/**
 * Shared PostgresEngine method catalog for the refactor-wave-1 W0 goldens
 * (EO8 SQL text, EO4 RLS scope inventory). Each case drives ONE public engine
 * method (one named option variant) through the recording fake in
 * `fake-postgres-sql.ts` with canned rows, so the method completes and every
 * statement it emits is captured. No database.
 *
 * DOMAIN_OF assigns every PostgresEngine prototype member to one of the 12 W1
 * domains or to an explicit out-of-scope bucket; the classification is itself
 * pinned by `sql-text/_classification.json` so a new method fails until it is
 * classified.
 */

import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { valueHash } from '../../src/core/chronicle/ontology.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { resetFtsLanguageCache } from '../../src/core/fts-language.ts';
import { makeFakeSql, type FakeSql, type RecordedStatement, type Responder } from './fake-postgres-sql.ts';
import { withEnv } from './with-env.ts';
import { LEGACY_EMBEDDING_CONFIG } from './legacy-embedding-config.ts';

export const W1_DOMAINS = [
  'pages', 'links', 'tags', 'timeline', 'sources', 'files',
  'chunks', 'facts', 'takes', 'salience', 'code-edges', 'cjk-search',
] as const;
export type W1Domain = typeof W1_DOMAINS[number];

/**
 * Out-of-scope buckets (not converted in W1). Values are `out-of-scope:<why>`.
 * searchKeyword / searchKeywordChunks are split: their CJK branch is the
 * `cjk-search` domain (cases tagged `#cjk`), the FTS branch is `search`.
 */
const OOS = {
  lifecycle: 'out-of-scope:lifecycle (connection, pool, transaction, raw seams)',
  helper: 'out-of-scope:internal-helper (private; exercised through public callers)',
  search: 'out-of-scope:search (FTS/vector hot paths, dialect-specific, not a W1 domain)',
  enrichment: 'out-of-scope:shared-read-enrichment (already one SQL copy in search/read-enrichment.ts)',
  stats: 'out-of-scope:stats-health (brain-wide aggregates)',
  config: 'out-of-scope:config',
  ingest: 'out-of-scope:ingest-log',
  eval: 'out-of-scope:eval-capture',
  dream: 'out-of-scope:dream-verdicts',
  raw: 'out-of-scope:raw-data',
  stub: 'out-of-scope:no-sql-stub',
  entityReads: 'out-of-scope:entity-reads (born in engine-sql/entity-reads.ts; pinned by test/engine-parity/entity-reads.test.ts)',
  importGuards: 'out-of-scope:import-guards (born in engine-sql/persistence-state.ts, transaction-settings.ts, belief.ts, access-control.ts; pinned by test/engine-parity/import-path.test.ts)',
  searchReads: 'out-of-scope:search-reads (born in engine-sql/search-reads.ts; pinned by test/engine-parity/search-reads.test.ts)',
  importWrites: 'out-of-scope:import-writes (born in engine-sql/chunks.ts, tags.ts, pages.ts; pinned by test/engine-parity/import-writes.test.ts)',
  largePage: 'out-of-scope:large-page (born in engine-sql/large-page.ts; pinned by test/engine-parity/large-page.test.ts and test/large-page-sql-pin.test.ts)',
  pageBody: 'out-of-scope:page-body (Wave B segmented storage, born in engine-sql/page-body.ts; pinned by test/engine-sql-page-body.test.ts)',
  cycleLocks: 'out-of-scope:cycle-locks (gbrain_cycle_locks leases, born in engine-sql/cycle-locks.ts; pinned by test/engine-parity/cycle-locks.test.ts)',
  withdrawalFence: 'out-of-scope:withdrawal-fence (born in engine-sql/withdrawal-fence.ts; pinned by test/withdrawal-fence-sql-pin.test.ts)',
  withdrawalPages: 'out-of-scope:withdrawal-pages (born in engine-sql/withdrawal-pages.ts; pinned by test/withdrawal-pages-sql-pin.test.ts)',
  fieldUsage: 'out-of-scope:field-usage (born in engine-sql/field-usage.ts; pinned by test/engine-parity/field-usage.test.ts and test/schema-field-usage-typed-members.test.ts)',
  identityDecisions: 'out-of-scope:identity-decisions (duplicate people PR 2, born in engine-sql/identity-decisions.ts; pinned by test/engine-parity/pages.test.ts and test/entity-dedupe-decisions.test.ts)',
  decideProposals: 'out-of-scope:decide-proposals (born in engine-sql/decide-proposals.ts; pinned by test/engine-parity/decide-proposals.test.ts)',
  decideStore: 'out-of-scope:decide-store (born in engine-sql/decide-store.ts; pinned by test/engine-parity/decide-store.test.ts)',
  openLoops: 'out-of-scope:open-loops (born in engine-sql/open-loops.ts; pinned by test/engine-parity/open-loops.test.ts)',
  timelineReads: 'out-of-scope:timeline-reads (born in engine-sql/timeline-reads.ts; pinned by test/engine-parity/timeline-reads.test.ts)',
  writeMisc: 'out-of-scope:write-misc (born in engine-sql/write-misc.ts; pinned by test/write-misc-sql-pin.test.ts)',
  ownerOnly: 'out-of-scope:owner-only-marks (catalog and trigger DDL, born in engine-sql/owner-only-marks.ts; pinned by test/engine-parity/owner-only-marks.test.ts)',
  wantedLinks: 'out-of-scope:wanted-links (born in engine-sql/wanted-links.ts; pinned by test/engine-parity/wanted-links.test.ts)',
  pageWriteRows: 'out-of-scope:page-write-rows (born in engine-sql/timeline.ts and takes.ts; pinned by test/engine-parity/timeline.test.ts and takes.test.ts)',
  aliasFanoutReads: 'out-of-scope:alias-fanout-reads (born in engine-sql/alias-fanout-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  cliReadsExport: 'out-of-scope:cli-export-reads (born in engine-sql/export-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  extractTakes: 'out-of-scope:extract-takes (born in engine-sql/belief.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  linkTemporal: 'out-of-scope:search-vector (born in engine-sql/search-vector.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  minionJobsHealth: 'out-of-scope:minion-jobs-health (born in engine-sql/jobs-health.ts; master text pinned by test/n3-sql-move-parity.test.ts, answers compared across engines by test/engine-parity/jobs-health.test.ts)',
  trustTierReads: 'out-of-scope:trust-tier-reads (born in engine-sql/trust-tier-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  withdrawalDiscovery: 'out-of-scope:withdrawal-discovery (born in engine-sql/withdrawal-discovery.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  callerRawSql: 'out-of-scope:caller-raw-sql (statements callers ran through executeRaw, now typed members; pinned byte-identical by test/engine-sql-caller-raw-sql-pins.test.ts)',
  factsPurge: 'out-of-scope:facts-purge (born in engine-sql/facts-purge.ts; pinned by test/engine-parity/facts-purge.test.ts)',
  factPurgeSites: 'out-of-scope:fact-purge-sites (the fact purge plan, transaction and segment-storage statements of engine-sql/facts-purge.ts; pinned by test/fact-purge-sites-sql-pin.test.ts and test/engine-parity/fact-purge-sites.test.ts)',
  factsPurgePlan: 'out-of-scope:facts-purge-plan (born in engine-sql/facts-purge-plan.ts; pinned by test/engine-parity/purge-plan.test.ts and test/purge-plan-sql-pin.test.ts)',
  factsPurgeSites: 'out-of-scope:facts-purge-sites (the purge, held-move and receipt statements of engine-sql/facts-purge.ts; pinned by test/facts-purge-sites-sql-pin.test.ts and test/engine-parity/facts-purge-sites.test.ts)',
  factsRecallSites: 'out-of-scope:facts-recall-sites (recall pool statements, born in engine-sql/facts-recall.ts; pinned byte-identical by test/facts-rest-sites-sql-pin.test.ts and test/engine-parity/facts-rest-sites.test.ts)',
  persistenceDeclaration: 'out-of-scope:persistence-declaration (born in engine-sql/persistence-declaration.ts; pinned by test/engine-parity/persistence-declaration.test.ts and, for requireSynchronousCommit, test/engine-parity/persistence.test.ts)',
  journal: 'out-of-scope:persistence-journal (born in engine-sql/persistence-journal.ts, persistence-claims.ts and persistence-housekeeping.ts; pinned by test/engine-parity/persistence.test.ts and test/persistence-journal-statements.test.ts)',
  effectScans: 'out-of-scope:persistence-effect-scans (born in engine-sql/persistence-effect-scans.ts; pinned by test/engine-parity/effect-scans.test.ts)',
  effectWorker: 'out-of-scope:persistence-effect-worker (born in engine-sql/persistence-effect-worker.ts; pinned by test/engine-parity/persistence.test.ts)',
  writerVersions: 'out-of-scope:writer-versions (born in engine-sql/writer-versions.ts; pinned by test/engine-parity/writer-versions.test.ts)',
  beliefLedger: 'out-of-scope:belief-ledger (born in engine-sql/belief-ledger.ts; pinned by test/engine-parity/belief-ledger.test.ts)',
  cliReadsImport: 'out-of-scope:cli-import-reads (born in engine-sql/cli-reads-import.ts; pinned by test/engine-parity/cli-reads-import.test.ts)',
  worktreeClaim: 'out-of-scope:worktree-claim (born in engine-sql/worktree-claim.ts; pinned by test/engine-parity/write-misc.test.ts)',
  writerAdmin: 'out-of-scope:writer-admin (born in engine-sql/writer-admin.ts; pinned by test/engine-parity/writer-admin.test.ts)',
  writeGuards: 'out-of-scope:write-guards (born in engine-sql/write-guards.ts; pinned by test/engine-parity/write-guards.test.ts and test/fold-hook-noop-6712.test.ts)',
  pageEmbeddingBudget: 'out-of-scope:page-embedding-budget (born in engine-sql/page-embedding-budget.ts; pinned by test/engine-parity/page-embedding-budget.test.ts and test/page-embedding-budget.test.ts)',
  embeddingInstall: 'out-of-scope:embedding-install (born in engine-sql/embedding-install.ts; pinned by test/engine-parity/embedding-install.test.ts and test/persistence-embedding-effects.test.ts)',
  pageVisibility: 'out-of-scope:page-visibility (born in engine-sql/page-visibility.ts; pinned by test/engine-parity/page-visibility.test.ts and test/page-visibility-sql-pin.test.ts)',
  remoteLinks: 'out-of-scope:remote-links (born in engine-sql/remote-links.ts; pinned by test/engine-parity/remote-links.test.ts)',
  trustProposals: 'out-of-scope:trust-proposals (born in engine-sql/trust-proposals.ts; pinned by test/engine-parity/trust-proposals.test.ts and test/engine-parity/trust-fence.test.ts)',
  minionJobs: 'out-of-scope:minion-jobs (born in engine-sql/jobs.ts and engine-sql/jobs-queue.ts; pinned by test/engine-parity/jobs.test.ts and jobs-queue.test.ts)',
  calibrationProfiles: 'out-of-scope:calibration-profiles (decide family group B, born in engine-sql/calibration-profiles.ts; pinned by test/engine-parity/calibration-profiles.test.ts)',
  trustWithdrawals: 'out-of-scope:trust-withdrawals (born in engine-sql/trust-withdrawals.ts; pinned by test/engine-parity/trust-withdrawals.test.ts and test/engine-parity/fact-purge-ledger.test.ts)',
  trustWriteGate: 'out-of-scope:trust-write-gate (born in engine-sql/trust-write-gate.ts; pinned by test/engine-parity/trust-write-gate.test.ts)',
  cliReadsOps: 'out-of-scope:cli-reads (born in engine-sql/cli-reads-ops.ts; pinned by test/engine-parity/cli-reads-ops.test.ts)',
  factsCycleSites: 'out-of-scope:facts-cycle-sites (born in engine-sql/facts-cycle.ts; pinned by test/engine-parity/facts-cycle-sites.test.ts and test/facts-cycle-sites-sql-pin.test.ts)',
  factsRestSites: 'out-of-scope:facts-rest-sites (write-path statements, born in engine-sql/facts-trust.ts; pinned byte-identical by test/facts-rest-sites-sql-pin.test.ts and test/engine-parity/facts-rest-sites.test.ts)',
  projectionRebuild: 'out-of-scope:projection-rebuild (born in engine-sql/projection-rebuild.ts; pinned by test/engine-parity/forget-rebuild.test.ts, test/engine-parity/projection-rebuild-steps.test.ts and test/projection-rebuild-sql-pin.test.ts)',
  connectGate: 'out-of-scope:connect-gate (born in engine-sql/connect-gate.ts; pinned by test/engine-parity/connect-gate.test.ts and test/cold-read-folded-statements.test.ts)',
  beliefPurge: 'out-of-scope:belief-purge (born in engine-sql/belief-purge.ts; pinned by test/engine-parity/belief-purge-probes.test.ts)',
  chunkReads: 'out-of-scope:chunk-reads (born in engine-sql/chunk-reads.ts; pinned by test/engine-parity/chunk-reads.test.ts)',
  notifier: 'out-of-scope:notifier (born in engine-sql/notifier.ts; pinned by test/engine-parity/notifier.test.ts and test/engine-sql-caller-raw-sql-pins.test.ts)',
  publicationJournal: 'out-of-scope:publication-journal (born in engine-sql/publication-journal.ts; pinned by test/engine-parity/bound-write.test.ts)',
  writerRelease: 'out-of-scope:writer-release (born in engine-sql/writer-release.ts; pinned by test/engine-parity/writer-release.test.ts)',
  linkReads: 'out-of-scope:link-reads (born in engine-sql/link-reads.ts; pinned by test/engine-parity/link-reads.test.ts)',
  segmentedPurgeWrites: 'out-of-scope:segmented-purge-writes (born in engine-sql/segmented-purge-writes.ts; pinned byte-identical by test/segmented-purge-writes-sql-pin.test.ts and test/engine-parity/segmented-purge-writes.test.ts)',
  contradictionsCycle: 'out-of-scope:contradictions-cycle (born in engine-sql/contradictions-cycle.ts; pinned byte-identical by test/family-tail-sites-sql-pin.test.ts and test/engine-parity/family-tail-sites.test.ts)',
  trustScan: 'out-of-scope:trust-scan (born in engine-sql/trust-scan.ts; pinned by test/engine-parity/trust-tier-reads.test.ts)',
} as const;

export const DOMAIN_OF: Record<string, string> = {
  "listGuestSourceRows": "out-of-scope:sources (member=listGuestSourceRows; SQL=src/core/engine-sql/doctor-sources.ts; parity=test/engine-parity/part6-sources-proof.test.ts:66)",
  "listCheckoutRoots": "out-of-scope:sources (member=listCheckoutRoots; SQL=src/core/engine-sql/doctor-sources.ts; parity=test/engine-parity/part6-sources-proof.test.ts:176)",
  "listPendingRoster": "out-of-scope:sources (member=listPendingRoster; SQL=src/core/engine-sql/doctor-sources.ts; parity=test/engine-parity/part6-sources-proof.test.ts:203)",
  "countDefaultSourceFiles": "out-of-scope:sources (member=countDefaultSourceFiles; SQL=src/core/engine-sql/doctor-sources.ts; parity=test/engine-parity/part6-sources-proof.test.ts:97)",
  "listAdoptedSkillPackSourceIds": "out-of-scope:sources (member=listAdoptedSkillPackSourceIds; SQL=src/core/engine-sql/doctor-sources.ts; parity=test/engine-parity/part6-sources-proof.test.ts:112)",
  "listTrustClaimTargets": "out-of-scope:sources (member=listTrustClaimTargets; SQL=src/core/engine-sql/doctor-facts-trust.ts; parity=test/engine-parity/part6-sources-proof.test.ts:126)",
  "readSoleSourceId": "out-of-scope:sources (member=readSoleSourceId; SQL=src/core/engine-sql/sources.ts; parity=test/engine-parity/part6-sources-proof.test.ts:220)",
  "listStaleSyncSourceIds": "out-of-scope:sources (member=listStaleSyncSourceIds; SQL=src/core/engine-sql/sources.ts; parity=test/engine-parity/part6-sources-proof.test.ts:220)",
  "lockAllSourceRows": "out-of-scope:sources (member=lockAllSourceRows; SQL=src/core/engine-sql/sources.ts; parity=test/engine-parity/part6-sources-proof.test.ts:220; invariant=test/part6-source-lock-invariant.test.ts)",
  "readSourceChunkerVersion": "out-of-scope:sources (member=readSourceChunkerVersion; SQL=src/core/engine-sql/sources.ts; parity=test/engine-parity/part6-chunks-proof.test.ts:8)",
  "setSourceChunkerVersion": "out-of-scope:sources (member=setSourceChunkerVersion; SQL=src/core/engine-sql/sources.ts; parity=test/engine-parity/part6-chunks-proof.test.ts:8)",
  'abortPurgedStagings': OOS.factPurgeSites,
  'addPersistenceCounters': OOS.writerRelease,
  'bumpSourcePurgeEpoch': OOS.beliefPurge,
  'chunkRead': OOS.helper,
  'clearChunkVectors': OOS.projectionRebuild,
  'clearUnkeptChunkVectors': OOS.projectionRebuild,
  'countFactFingerprintLeftovers': OOS.factsPurge,
  'countLegacyDerivedPages': OOS.factsPurgeSites,
  'countPendingTextChunks': OOS.projectionRebuild,
  'countPurgeFingerprintResidue': OOS.factsPurgeSites,
  'countPurgeReviewRows': OOS.factPurgeSites,
  'countPurgeVersionsCarryingClaim': OOS.factPurgeSites,
  'countUnscannedTrustRows': OOS.trustTierReads,
  'deactivateDerivedTakes': OOS.factsRestSites,
  'deletePageViewDigests': OOS.factPurgeSites,
  'deleteProjectionJob': OOS.journal,
  'deletePurgeTakeProposals': OOS.factPurgeSites,
  'deletePurgedStagingParts': OOS.factPurgeSites,
  'deleteRewrittenSegmentDerivations': OOS.segmentedPurgeWrites,
  'deleteUnkeptChunks': OOS.projectionRebuild,
  'deleteUnreferencedPurgedTexts': OOS.factPurgeSites,
  'endBeliefLifetime': OOS.beliefLedger,
  'expireDerivedFacts': OOS.factsRestSites,
  'findPurgeBlockedPublication': OOS.factPurgeSites,
  'findTopologyChanges': OOS.journal,
  'hasBeliefEvents': OOS.beliefPurge,
  'hasCompanyBrainReceipt': OOS.cliReadsImport,
  'hasDrainableProjectionJob': OOS.projectionRebuild,
  'hasNotifierCoverage': OOS.notifier,
  'hasPersistenceTable': OOS.connectGate,
  'hasUnsealedPages': OOS.chunkReads,
  'insertBeliefEvents': OOS.beliefLedger,
  'insertFactWithdrawal': OOS.trustWithdrawals,
  'insertHoldingPagePurges': OOS.factPurgeSites,
  'insertPurgeEffects': OOS.factPurgeSites,
  'isDeferredReplacementHeld': OOS.projectionRebuild,
  'linkRead': OOS.helper,
  'listAmendmentsNotApplied': OOS.trustTierReads,
  'listBeliefEventsForPurgeProbe': OOS.factsPurgeSites,
  'listClaimPendingSourceIds': OOS.trustScan,
  'listCorePageRows': OOS.trustTierReads,
  'listDerivedRows': OOS.factsRestSites,
  'listFactContextsForPurgeProbe': OOS.factsPurgeSites,
  'listHeldFenceCells': OOS.cliReadsOps,
  'listLiveChunksByIds': OOS.contradictionsCycle,
  'listLiveTakesByIds': OOS.contradictionsCycle,
  'listManagedRootBindings': OOS.connectGate,
  'listNearestFactsForPurge': OOS.factsPurgeSites,
  'listPageChangeReasons': OOS.factsPurgeSites,
  'listPageGitEffectsForStrip': OOS.factsPurgeSites,
  'listPageProseHits': OOS.factsPurgeSites,
  'listPageRefsByIds': OOS.trustTierReads,
  'listPageSourcePathsForPurge': OOS.factsPurgeSites,
  'listPageTrustTiersByKey': OOS.trustTierReads,
  'listPurgeStreamSlugs': OOS.factPurgeSites,
  'listPurgedPageRevisions': OOS.factPurgeSites,
  'listPurgedTakeRows': OOS.trustWithdrawals,
  'listRequestsHoldingStagings': OOS.factsPurgePlan,
  'listRequestsRecordingReasons': OOS.factsPurgeSites,
  'listSegmentedPageBodies': OOS.factsPurgeSites,
  'listSegmentedVersionBodies': OOS.factsPurgeSites,
  'listSegmentedVersionsForPurge': OOS.factPurgeSites,
  'listStaleChunkVectors': OOS.projectionRebuild,
  'listTrustScanRows': OOS.trustTierReads,
  'listValidTimeIdentities': OOS.trustTierReads,
  'listVisibleBeliefLifetimes': OOS.trustTierReads,
  'lockLivePagesByKey': OOS.trustTierReads,
  'markNeedsRederive': OOS.factsRestSites,
  'pageAwaitsRederive': OOS.trustTierReads,
  'pickValidTimeEdition': OOS.trustTierReads,
  'publicationJournalStore': OOS.publicationJournal,
  'purgeCalibrationProfilesByWave': OOS.calibrationProfiles,
  'queuePageProjectionJob': OOS.projectionRebuild,
  'readAccessMembers': OOS.callerRawSql,
  'readAdmissionRate': OOS.journal,
  'readBeliefFactsById': OOS.beliefLedger,
  'readBeliefHistoryRows': OOS.trustTierReads,
  'readCapacityForecastInputs': OOS.journal,
  'readChunkKeepState': OOS.projectionRebuild,
  'readChunkRowsFingerprint': OOS.projectionRebuild,
  'readCursorEdition': OOS.trustTierReads,
  'readDeletePageRequest': OOS.factsPurgeSites,
  'readFenceOverlayRows': OOS.cliReadsOps,
  'readJournalLimitRows': OOS.journal,
  'readLinkContextMatches': OOS.linkReads,
  'readLinkContextOriginPages': OOS.linkReads,
  'readLiveStoredBody': OOS.factsCycleSites,
  'readNotifierStatusRows': OOS.notifier,
  'readOpenBeliefLifetimes': OOS.beliefLedger,
  'readOwnerHostBinding': OOS.journal,
  'readPageOrigin': OOS.writeGuards,
  'readPageVersionEdition': OOS.trustTierReads,
  'readProjectionHead': OOS.projectionRebuild,
  'readPurgeReceiptSourcePath': OOS.factsPurgeSites,
  'readRowTrustRows': OOS.cliReadsImport,
  'readSourceIncarnation': OOS.cliReadsImport,
  'readSourcePurgeEpoch': OOS.callerRawSql,
  'readSourcePurgeFlags': OOS.trustWithdrawals,
  'readStoredConfigValue': OOS.callerRawSql,
  'readTrustScanCeilings': OOS.trustScan,
  'readTrustScanCursor': OOS.trustScan,
  'readWorktreeManifest': OOS.writerAdmin,
  'readWriteRequestsByRequestIds': OOS.journal,
  'rearmLinksEffects': OOS.remoteLinks,
  'redactVersionChangeReasons': OOS.factPurgeSites,
  'releaseDeferredReplacementClaim': OOS.projectionRebuild,
  'releaseUnpublishedClaim': OOS.journal,
  'renewDeferredReplacementClaim': OOS.projectionRebuild,
  'sealImportedPage': OOS.writeGuards,
  'setProjectionChunkerVersion': OOS.projectionRebuild,
  'setPurgeVersionBody': OOS.factPurgeSites,
  'setWriteContext': OOS.importGuards,
  'softDeleteDerivedPages': OOS.factsRestSites,
  'storeSegmentDerivationsIfLive': OOS.callerRawSql,
  'upsertPageWriteGateReceipt': OOS.trustWriteGate,
  'vacuumPurgedTables': OOS.factsPurgeSites,
  'writeTrustScanCursor': OOS.trustScan,
  'aliasFanoutRead': OOS.helper,
  'beginSnapshotRead': OOS.importGuards,
  'cliReads': OOS.helper,
  'compactTerminalIntent': OOS.journal,
  'completeEffectRow': OOS.effectWorker,
  'completeWriteRow': OOS.journal,
  'configRead': OOS.helper,
  'countPagePurgeTombstones': OOS.factsPurgeSites,
  'countPurgeProbe': OOS.factsPurgePlan,
  'declarePersistence': OOS.persistenceDeclaration,
  'deleteOpCheckpoint': OOS.writeMisc,
  'deleteOwnedLinks': OOS.remoteLinks,
  'deletePurgeDecideProposals': OOS.factPurgeSites,
  'deletePurgeReviewProposals': OOS.factPurgeSites,
  'deletePurgeReviewQueue': OOS.factPurgeSites,
  'directRawSql': OOS.helper,
  'engineSqlRead': OOS.helper,
  'failEffectRow': OOS.effectWorker,
  'findTakeId': OOS.extractTakes,
  'getLatestCalibrationProfile': OOS.calibrationProfiles,
  'getTrustProposal': OOS.trustProposals,
  'getWriteGateHoldRow': OOS.trustWriteGate,
  'insertCalibrationProfile': OOS.calibrationProfiles,
  'insertFactPurge': OOS.factsPurge,
  'insertPublicationEffects': OOS.journal,
  'insertTakePurge': OOS.factPurgeSites,
  'insertTrustProposal': OOS.trustProposals,
  'insertWriteRequest': OOS.journal,
  'installChunkEmbeddings': OOS.embeddingInstall,
  'isFactPurged': OOS.trustWithdrawals,
  'listFactProvenance': OOS.callerRawSql,
  'listGuestSourceIds': OOS.cliReadsImport,
  'listPurgeEffects': OOS.factsPurgeSites,
  'listPurgeProbeItems': OOS.factsPurgePlan,
  'listSlotRows': OOS.factsRecallSites,
  'listSlugAliases': OOS.callerRawSql,
  'listTrustProposals': OOS.trustProposals,
  'listWriteGateHoldRows': OOS.trustWriteGate,
  'listWriteGateReceiptsFor': OOS.trustWriteGate,
  'loadPurgeTarget': OOS.factsPurge,
  'lockEffectClaimRow': OOS.embeddingInstall,
  'lockEffectGuard': OOS.effectWorker,
  'lockEmbeddingSwitch': OOS.embeddingInstall,
  'lockPersistenceCounters': OOS.journal,
  'lockSourceRow': 'sources',
  'lockWriteRequest': OOS.journal,
  'lockWriteRequestsById': OOS.journal,
  'markBeliefCommits': OOS.beliefLedger,
  'openPageEmbeddingHold': OOS.pageEmbeddingBudget,
  'ownRawRead': OOS.helper,
  'probePurgeDerivations': OOS.factsPurgeSites,
  'readAccessTokenWriteGrant': OOS.journal,
  'readAudiencePrincipals': OOS.callerRawSql,
  'readBeliefStateRows': OOS.beliefLedger,
  'readCounterRows': OOS.journal,
  'readEmbeddingCompletion': OOS.embeddingInstall,
  'readFolderAccess': OOS.callerRawSql,
  'readLinkTargetPages': OOS.remoteLinks,
  'readLinkedMember': OOS.callerRawSql,
  'readLiveMember': OOS.callerRawSql,
  'readLivePageIdBySlug': OOS.extractTakes,
  'readMayActFor': OOS.callerRawSql,
  'readOAuthClientWriteGrant': OOS.journal,
  'readOauthClient': OOS.minionJobs,
  'readOwnedLinks': OOS.remoteLinks,
  'readOwnerOnlySourceConfig': OOS.callerRawSql,
  'readOwnerOnlySourcesPresent': OOS.callerRawSql,
  'readPageEmbeddingBudget': OOS.pageEmbeddingBudget,
  'readPageIndexingState': OOS.writeGuards,
  'readPageTrustRows': OOS.cliReadsImport,
  'readReflexLiveKeys': OOS.callerRawSql,
  'readReflexPages': OOS.callerRawSql,
  'readRequestEffects': OOS.effectScans,
  'readScopeSourceConfigs': OOS.callerRawSql,
  'readSegmentedEmbedPage': OOS.pageBody,
  'readSegmentedGateEvidence': OOS.writerVersions,
  'readSourceMembership': OOS.journal,
  'readSourceRow': 'sources',
  'readWriteRequest': OOS.journal,
  'readWriteRequestById': OOS.journal,
  'readWriteVisibilityProbe': OOS.pageVisibility,
 
  'readWriterSlugFence': OOS.pageVisibility,
  'recordPageEmbeddingHold': OOS.pageEmbeddingBudget,
  'releasePageEmbeddingLease': OOS.cycleLocks,
  'renewEffectClaim': OOS.effectWorker,
  'renewPageEmbeddingLease': OOS.cycleLocks,
  'renewWriteClaim': OOS.journal,
  'requireSynchronousCommit': OOS.persistenceDeclaration,
  'reservePageEmbedding': OOS.pageEmbeddingBudget,
  'setEffectTransactionLimits': OOS.remoteLinks,
  'setPurgeProbeTimeout': OOS.factsPurgeSites,
  'settlePageEmbeddingReservation': OOS.pageEmbeddingBudget,
  'shareLockWriteCredential': OOS.journal,
  'stampWriteClaim': OOS.journal,
  'takePageEmbeddingLease': OOS.cycleLocks,
  'upsertPagePurges': OOS.factsPurge,
  'upsertWriteGateHold': OOS.trustWriteGate,
  'upsertWriteGateReceipt': OOS.trustWriteGate,
  'worktreeClaimStore': OOS.worktreeClaim,
  'writerAdminStore': OOS.writerAdmin,
  'resolveCaseSensitiveAliases': OOS.aliasFanoutReads,
  'readPageTitle': OOS.aliasFanoutReads,
  'readPageAliasRows': OOS.aliasFanoutReads,
  'readEntityAliasRows': OOS.aliasFanoutReads,
  'listExportPageKeys': OOS.cliReadsExport,
  'readExportWithdrawalLedgerBytes': OOS.cliReadsExport,
  'listExportWithdrawals': OOS.cliReadsExport,
  'readExportPageRows': OOS.cliReadsExport,
  'normalizeFenceLines': OOS.cliReadsExport,
  'readSegmentedPageHead': OOS.cliReadsExport,
  'readBodyManifestRows': OOS.cliReadsExport,
  'readBodyManifestMeta': OOS.cliReadsExport,
  'readBodyManifestOutline': OOS.cliReadsExport,
  'listForcedCutSeqs': OOS.cliReadsExport,
  'readSegmentedVersionBodyBytes': OOS.cliReadsExport,
  'listAccessPolicySourceIds': OOS.cliReadsExport,
  'listCoveredSources': OOS.extractTakes,
  'countSearchVectorRows': OOS.linkTemporal,
  'readQueueHealthSignals': OOS.minionJobsHealth,
  'listWaitingByQueue': OOS.minionJobsHealth,
  'readQueueDivergence': OOS.minionJobsHealth,
  'listQueueWedgeCounts': OOS.minionJobsHealth,
  'listPrivateQueueHealth': OOS.minionJobsHealth,
  'readWedgeSignals': OOS.minionJobsHealth,
  'readOldestWaitingAge': OOS.minionJobsHealth,
  'listStuckActiveJobsByName': OOS.minionJobsHealth,
  'listVersionTrustTiers': OOS.trustTierReads,
  'listVersionReasonWriters': OOS.trustTierReads,
  'readWithdrawalDiscovery': OOS.withdrawalDiscovery,
  'applyDecideReviewQueue': OOS.decideProposals,
  'applyDecideSweepDeferred': OOS.decideProposals,
  'getDecideProposal': OOS.decideProposals,
  'getDecideReviewProposal': OOS.decideProposals,
  'insertDecideProposal': OOS.decideProposals,
  'insertDecideReviewProposal': OOS.decideProposals,
  'listDecideProposalIds': OOS.decideProposals,
  'listDecideProposals': OOS.decideProposals,
  'listDecideProposedPairs': OOS.decideProposals,
  'listDecideReviewProposalIds': OOS.decideProposals,
  'listDecideReviewProposals': OOS.decideProposals,
  'listDueDecideReviewQueue': OOS.decideProposals,
  'listDueDecideSweepDeferred': OOS.decideProposals,
  'readProposalReviewRates': OOS.decideProposals,
  'transitionDecideProposal': OOS.decideProposals,
  'transitionDecideReviewProposal': OOS.decideProposals,
  'attachSourcePath': OOS.writeMisc,
  'expireMemoryProposals': OOS.writeMisc,
  'getWorktreeBinding': OOS.writeMisc,
  'hasExtractedEvents': OOS.writeMisc,
  'hasLabelledOnlyMember': OOS.writeMisc,
  'hasNonOwnerAccessHolder': OOS.writeMisc,
  'listAccessTokens': OOS.writeMisc,
  'listActiveAccessMembers': OOS.writeMisc,
  'listAwaitingMemoryProposals': OOS.writeMisc,
  'listMemoryProposalRows': OOS.writeMisc,
  'listOwnerProposalRows': OOS.writeMisc,
  'listSharedSkillPackRoots': OOS.writeMisc,
  'listSynopsisSourceIds': OOS.writeMisc,
  'purgeMemoryProposals': OOS.writeMisc,
  'readAdmissionSource': OOS.writeMisc,
  'readHealthMemoClock': OOS.writeMisc,
  'readMemoryProposal': OOS.writeMisc,
  'readOpCheckpointKeys': OOS.writeMisc,
  'readPendingProposalSummary': OOS.writeMisc,
  'readSourceState': OOS.writeMisc,
  'sharedSkillPackTablePresent': OOS.writeMisc,
  'closeOpenLoop': OOS.openLoops,
  'listOpenLoops': OOS.openLoops,
  'readEntityOpenLoops': OOS.openLoops,
  'countOpenLoopsByCounterpartyEmail': OOS.openLoops,
  'listPendingCoreEditNotices': OOS.trustTierReads,
  'purgeStaleAppliedCaptures': OOS.writeMisc,
  'upsertOpenLoop': OOS.openLoops,
  'countSegmentedTimelinePages': OOS.timelineReads,
  'countTimelineCommentMarkupRows': OOS.timelineReads,
  'deleteTimelineRows': OOS.timelineReads,
  'listStoredTimelineRowsOrdered': OOS.timelineReads,
  'listTimelineOrphanPages': OOS.timelineReads,
  'readMaxTimelineEntryId': OOS.timelineReads,
  'sampleEffectiveDateSources': OOS.timelineReads,
  'sampleEffectiveDates': OOS.timelineReads,
  'storedTimelineRowsByPageIds': OOS.timelineReads,
  'dailyDecideSpend': OOS.decideStore,
  'decideConflictNoEntityCounts': OOS.decideStore,
  'decideSlotUsage': OOS.decideStore,
  'deleteDecideState': OOS.decideStore,
  'ensureDecideState': OOS.decideStore,
  'getDecideCalibration': OOS.decideStore,
  'insertDecideCalibration': OOS.decideStore,
  'insertDecideReceipts': OOS.decideStore,
  'insertDecideSpend': OOS.decideStore,
  'listDecideCalibrations': OOS.decideStore,
  'listDecideMixedModelDecisions': OOS.decideStore,
  'listDecideReceiptStats': OOS.decideStore,
  'listDecideReplayReceipts': OOS.decideStore,
  'listDecideResolvedModels': OOS.decideStore,
  'listDecideSpendBySlot': OOS.decideStore,
  'pruneDecideReceipts': OOS.decideStore,
  'readDecideState': OOS.decideStore,
  'setDecideCalibrationRetired': OOS.decideStore,
  'storeDecideQualification': OOS.decideStore,
  'upsertDecideState': OOS.decideStore,
  'hasWithdrawnFenceClaim': OOS.withdrawalFence,
  'invalidateWithdrawnPages': OOS.withdrawalPages,
  'listSegmentedPages': OOS.withdrawalPages,
  'searchRead': OOS.helper,
  'twinRead': OOS.helper,
  'engineRead': OOS.helper,
  'timelineRead': OOS.helper, 'timelineBoundedRead': OOS.helper, 'decideRead': OOS.helper,
  'writeMiscReads': OOS.helper, 'writeMiscRead': OOS.helper,
  'countOnboardSignal': OOS.stats,
  'readFieldUsageSamples': OOS.fieldUsage,
  'cosinesByChunkIds': OOS.searchReads,
  'hasSupersedeEdges': OOS.searchReads,
  'supersedingPageSlugs': OOS.searchReads,
  'pagesLinkingTo': OOS.searchReads,
  'aliasCanonicalRefs': OOS.searchReads,
  'pageCollapseFacts': OOS.searchReads,
  'readPageTwinCandidates': OOS.searchReads,
  'readPageTwinMeta': OOS.searchReads,
  'slugsEndingIn': OOS.searchReads,
  'generatedPagesIn': OOS.searchReads,
  'livePageIdsAt': OOS.searchReads,
  'deleteChunksExcept': OOS.importWrites,
  'setChunkerVersion': OOS.importWrites,
  'writeTextProjectionSeal': OOS.importWrites,
  'moveChunkIndexes': OOS.importWrites,
  'getChunkReuseRows': OOS.importWrites,
  'pruneFrontmatterTags': OOS.importWrites,
  'addPageTagsById': OOS.importWrites,
  'getPageSealState': OOS.importWrites,
  'replaceDerivedAliases': OOS.importWrites,
  'refreshPageOrigin': OOS.importWrites,
  'readPageBodySizes': OOS.largePage,
  'readStoredBodyBytes': OOS.largePage,
  'constructor': OOS.lifecycle,
  'registerBeforeDisconnect': OOS.lifecycle,
  'sql': OOS.lifecycle,
  'engineSql': OOS.helper,
  'directEngineSql': OOS.helper,
  'engineSqlOn': OOS.helper,
  'autocommitSql': OOS.helper,
  'rlsScopeBindingEnabled': OOS.helper,
  'withScopedReadTransaction': OOS.helper,
  'preparationRead': OOS.helper,
  'jitOffRead': OOS.helper,
  'readTransaction': OOS.helper,
  'connect': OOS.lifecycle,
  'connectedDatabaseUrl': OOS.lifecycle,
  'disconnect': OOS.lifecycle,
  'disconnectInternal': OOS.helper,
  'initSchema': OOS.lifecycle,
  'holdSchemaMigrationLock': OOS.lifecycle,
  'ownerOnlyMarkTriggers': OOS.ownerOnly,
  'lockRegisteredSourceIds': OOS.wantedLinks,
  'replaceWantedLinkRows': OOS.wantedLinks,
  'removeTimelineRows': OOS.pageWriteRows,
  'updateTimelineDetails': OOS.pageWriteRows,
  'matchTakeRows': OOS.pageWriteRows,
  'deleteTakeRows': OOS.pageWriteRows,
  'listIdentityDecisions': OOS.identityDecisions,
  'listRestrictedIdentityMembers': OOS.identityDecisions,
  'applyIdentityDecisions': OOS.identityDecisions,
  'applyForwardReferenceBootstrap': OOS.helper,
  'transaction': OOS.lifecycle,
  'transactionDirect': OOS.lifecycle,
  'transactionOn': OOS.helper,
  'withReservedConnection': OOS.lifecycle,
  'getPoolDiagnostics': OOS.lifecycle,
  'onCheckout': OOS.lifecycle,
  'reconnect': OOS.lifecycle,
  'runUnsafe': OOS.helper,
  'executeRaw': OOS.lifecycle,
  'executeRawDirect': OOS.lifecycle,
  'keywordBoundedRead': OOS.lifecycle,
  'runMigration': OOS.lifecycle,
  'getBulkRetryOpts': OOS.helper,
  'batchRetry': OOS.helper,
  'connRetry': OOS.helper,
  'resolveFactsEmbeddingCast': OOS.helper,
  'activeEmbeddingColId': OOS.helper,
  '_upsertChunksOnce': OOS.helper,
  '_searchKeywordCJK': OOS.helper,
  'runVectorAttempt': OOS.helper,
  'vectorIterativeScanSupported': OOS.helper,
  'keywordStatementTimeoutSetting': OOS.helper,

  // pages
  'getPage': 'pages', 'readPageSnapshot': 'pages', 'readPageSnapshotsBatch': 'pages', 'lockPageKeys': 'pages', 'findDuplicatePage': 'pages', 'findDuplicatePages': 'pages',
  'putPage': 'pages', 'deletePage': 'pages', 'deletePages': 'pages', 'resolveSlugsByPaths': 'pages',
  'softDeletePage': 'pages', 'softDeletePages': 'pages', 'restorePage': 'pages', 'purgeDeletedPages': 'pages',
  'refreshPageBody': 'pages', 'updatePageContextualRetrievalState': 'pages', 'listPages': 'pages',
  'findPages': 'pages', 'listKnownNames': 'pages', 'countPagesBy': 'pages',
  'getAllSlugs': 'pages', 'listAllPageRefs': 'pages', 'listEntityKeyRows': 'pages', 'listPrefixSampledPages': 'pages', 'listCorpusSample': 'pages',
  'resolveSlugs': 'pages', 'findByTitleFuzzy': 'pages', 'getPageTimestamps': 'pages',
  'createVersion': 'pages', 'getVersions': 'pages', 'revertToVersion': 'pages', 'updateSlug': 'pages',
  'resolveSlugWithAlias': 'pages', 'resolveSlugWithAliasDetailed': 'pages', 'setPageAliases': 'pages',
  'countStalePagesForExtraction': 'pages', 'listStalePagesForExtraction': 'pages', 'markPagesExtractedBatch': 'pages',
  'markPagesAttendanceBlocked': 'pages',
  'countStaleFrontmatterKeyPages': 'pages', 'listStaleFrontmatterKeyPages': 'pages', 'stripStaleFrontmatterKeys': 'pages',
  // links
  'addLink': 'links', 'addLinksBatch': 'links', 'replaceDerivedLinks': 'links', 'replaceDerivedLinksBatch': 'links', 'removeLinksByPagesAndSource': 'links',
  'removeLink': 'links', 'getLinks': 'links', 'getBacklinks': 'links', 'listLinkSources': 'links',
  'traverseGraph': 'links', 'traversePaths': 'links', 'traversePathsDetailed': 'links', 'findOrphanPages': 'links',
  'rewriteLinks': OOS.stub,
  // tags
  'addTag': 'tags', 'removeTag': 'tags', 'getTags': 'tags',
  // timeline
  'addTimelineEntry': 'timeline', 'addTimelineEntriesBatch': 'timeline', 'getTimeline': 'timeline',
  'getTimelineForDate': 'timeline', 'getSince': 'timeline', 'getOnThisDay': 'timeline', 'getLastSeen': 'timeline',
  'upsertEventProjection': 'timeline',
  // cycle locks (retry/direct-pool transport differs per method; the lease statements are pinned by the parity cases)
  'acquireCycleLock': OOS.cycleLocks, 'refreshCycleLock': OOS.cycleLocks, 'releaseCycleLock': OOS.cycleLocks,
  'readCycleLocks': OOS.cycleLocks, 'deleteCycleLock': OOS.cycleLocks, 'deleteCycleLockIfStale': OOS.cycleLocks,
  // sources
  'listAllSources': 'sources', 'listSourceLocalPaths': 'sources', 'updateSourceConfig': 'sources', 'getSource': 'sources',
  // files
  'upsertFile': 'files', 'getFile': 'files', 'listFilesForPage': 'files', 'listFiles': 'files',
  // chunks
  'upsertChunks': 'chunks', 'sealChunks': 'chunks', 'getChunks': 'chunks', 'getChunkPage': 'chunks', 'getChunkWindows': 'chunks', 'countStaleChunks': 'chunks', 'sumStaleChunkChars': 'chunks',
  'setPageEmbeddingSignature': 'chunks', 'invalidateStaleSignatureEmbeddings': 'chunks',
  'invalidateContentDriftEmbeddings': 'chunks', 'listStaleChunks': 'chunks',
  'countChunklessPagesWithContent': 'chunks', 'listChunklessPagesWithContent': 'chunks', 'deleteChunks': 'chunks',
  'readEmbeddingStateCounts': 'chunks', 'listEmbeddingStateRows': 'chunks',
  'allocateBodyOccurrenceIds': OOS.pageBody, 'stageSegmentTexts': OOS.pageBody, 'readSegmentTexts': OOS.pageBody, 'stageManifestRows': OOS.pageBody, 'readManifest': OOS.pageBody, 'stageSegmentChunks': OOS.pageBody, 'createSegmentedPageShell': OOS.pageBody, 'flipBodyGeneration': OOS.pageBody, 'sealSegmentedPage': OOS.pageBody, 'openBodyStaging': OOS.pageBody, 'setBodyStagingState': OOS.pageBody, 'sweepSegments': OOS.pageBody,
  'readSegmentDerivations': OOS.pageBody, 'upsertSegmentDerivations': OOS.pageBody, 'retireSegmentDerivations': OOS.pageBody,
  'getEmbeddingsByChunkIds': 'chunks', 'getChunksWithEmbeddings': 'chunks',
  // facts (incl. the ontology rows of the facts table)
  'insertFact': 'facts', 'expireFact': 'facts', 'insertFacts': 'facts', 'deleteFactsForPage': 'facts',
  'listFactsByEntity': 'facts', 'listFactsSince': 'facts', 'listFactsKeyset': 'facts', 'listFactsBySession': 'facts', 'listSupersessions': 'facts',
  'countUnconsolidatedFacts': 'facts', 'findCandidateDuplicates': 'facts', 'consolidateFact': 'facts',
  'findTrajectory': 'facts', 'getFactsHealth': 'facts', 'migrateFactsToCanonical': 'facts',
  'mergeOntologyFact': 'facts', 'getOntology': 'facts', 'discoverOntologyDimensions': 'facts', 'findOntologyConflicts': 'facts',
  // takes (incl. contradictions + synthesis evidence, peeled in postgres-engine/takes.ts)
  'addTakesBatch': 'takes', 'listActiveTakesForPages': 'takes', 'writeContradictionsRun': 'takes',
  'loadContradictionsTrend': 'takes', 'getContradictionCacheEntry': 'takes', 'putContradictionCacheEntry': 'takes',
  'sweepContradictionCache': 'takes', 'listTakes': 'takes', 'searchTakes': 'takes', 'searchTakesVector': 'takes',
  'getTakeEmbeddings': 'takes', 'countStaleTakes': 'takes', 'listStaleTakes': 'takes', 'updateTakeEmbeddings': 'takes',
  'updateTake': 'takes', 'supersedeTake': 'takes', 'resolveTake': 'takes', 'getScorecard': 'takes',
  'getCalibrationCurve': 'takes', 'addSynthesisEvidence': 'takes',
  // salience
  'batchLoadEmotionalInputs': 'salience', 'setEmotionalWeightBatch': 'salience', 'getRecentSalience': 'salience',
  'listEnrichCandidates': 'salience', 'findAnomalies': 'salience',
  // code-edges
  'addCodeEdges': 'code-edges', 'deleteCodeEdgesForChunks': 'code-edges', 'getCallersOf': 'code-edges',
  'getCalleesOf': 'code-edges', 'getEdgesByChunk': 'code-edges',
  'getCodeTraversalCache': 'code-edges', 'putCodeTraversalCache': 'code-edges', 'clearCodeTraversalCache': 'code-edges',
  // cjk-search: the CJK branch of the two keyword methods (cases tagged #cjk)
  'searchKeyword': 'cjk-search', 'searchKeywordChunks': 'cjk-search',

  // out of scope
  'searchTitles': OOS.search, 'countKeywordPages': OOS.search, 'searchKeywordPages': OOS.search, 'searchVector': OOS.search, 'explainVectorSearch': OOS.search,
  'relationalFanout': OOS.enrichment, 'relationalChainHop': OOS.enrichment, 'getBacklinkCounts': OOS.enrichment, 'getAdjacencyBoosts': OOS.enrichment,
  'getContentFlagsByPageIds': OOS.enrichment, 'getUnverifiedExtractionPageIds': OOS.enrichment,
  'getEffectiveDates': OOS.enrichment, 'getSalienceScores': OOS.enrichment, 'resolveAliases': OOS.enrichment,
  'getStats': OOS.stats, 'getHealth': OOS.stats,
  'getConfig': OOS.config, 'setConfig': OOS.config, 'unsetConfig': OOS.config, 'listConfigKeys': OOS.config, 'getAllConfig': OOS.config, 'getConfigValues': OOS.config,
  // import guards (typed reads and writes the default import path runs)
  'listLocalPathSources': 'sources', 'listSourceRoutingRows': 'sources', 'countDefaultSourceSplit': 'sources', 'listImportOriginDirs': 'sources', 'sampleImportedDirSlugs': 'sources', 'sampleDefaultHashTwinSlugs': 'sources', 'listActiveSourceConfigs': 'sources', 'markSourceSynced': 'sources', 'listSourceRecords': OOS.cliReadsImport, 'readIgnoredPrivacyLabelPages': OOS.entityReads, 'readLivePageFrontmatter': OOS.callerRawSql, 'readGuestSourceRow': OOS.cliReadsImport, 'ownsSchemaTables': OOS.journal, 'readWriterAdminState': OOS.writerAdmin,
  'readManagedModeRows': OOS.importGuards, 'getSourceStrictness': OOS.importGuards, 'readPersistenceBrainId': OOS.importGuards,
  'readLocalWriterRow': OOS.importGuards, 'insertLocalWriterRow': OOS.importGuards, 'readTransactionSettings': OOS.importGuards,
  'applyTransactionSettings': OOS.importGuards, 'readLedgerSource': OOS.importGuards, 'isFolderRestricted': OOS.importGuards,
  'logIngest': OOS.ingest, 'getIngestLog': OOS.ingest,
  'logEvalCandidate': OOS.eval, 'listEvalCandidates': OOS.eval, 'deleteEvalCandidatesBefore': OOS.eval,
  'logEvalCaptureFailure': OOS.eval, 'listEvalCaptureFailures': OOS.eval,
  'getDreamVerdict': OOS.dream, 'putDreamVerdict': OOS.dream, 'sweepDreamVerdicts': OOS.dream,
  'putRawData': OOS.raw, 'getRawData': OOS.raw,
  // Explicit manifest Part 6 members with member-specific parity declarations.
  "addJobTokens": "out-of-scope:minion-jobs (member=addJobTokens; parity=test/engine-parity/jobs-insight.test.ts:113)",
  "addWakeCron": "out-of-scope:jobs-wake (member=addWakeCron; parity=test/engine-parity/jobs-wake.test.ts:309; test/engine-parity/jobs-wake.test.ts:340; test/engine-parity/jobs-wake.test.ts:369; test/engine-parity/jobs-wake.test.ts:484)",
  "cancelJobs": "out-of-scope:minion-jobs (member=cancelJobs; parity=test/engine-parity/dream-cycle-sites.test.ts:168; test/engine-parity/jobs-subagent.test.ts:556; test/engine-parity/jobs-wake.test.ts:421)",
  "claimEffectRecovery": "out-of-scope:persistence-effect-worker (member=claimEffectRecovery; parity=test/engine-parity/managed-claims-on-rust.test.ts:238)",
  "coalesceOnIdempotencyKey": "out-of-scope:minion-jobs (member=coalesceOnIdempotencyKey; parity=test/engine-parity/jobs.test.ts:140)",
  "completeSubagentToolExecution": "out-of-scope:jobs-subagent (member=completeSubagentToolExecution; parity=test/engine-parity/jobs-subagent.test.ts:224; test/engine-parity/jobs-subagent.test.ts:250; test/engine-parity/jobs-subagent.test.ts:316; test/engine-parity/jobs-subagent.test.ts:365; test/engine-parity/jobs-subagent.test.ts:400; test/engine-parity/jobs-subagent.test.ts:448; test/engine-parity/jobs-subagent.test.ts:469)",
  "countDatedMeetingPages": "out-of-scope:link-reads (member=countDatedMeetingPages; parity=test/engine-parity/link-reads.test.ts:99)",
  "countDistinctInboundLinkers": "out-of-scope:entity-reads (member=countDistinctInboundLinkers; parity=test/engine-parity/person-duplicates.test.ts:122; test/engine-parity/person-duplicates.test.ts:135)",
  "countEntityPages": "out-of-scope:link-reads (member=countEntityPages; parity=test/engine-parity/link-reads.test.ts:50)",
  "countFactRelinkOutcomes": "out-of-scope:facts-doctor (member=countFactRelinkOutcomes; parity=test/engine-parity/facts-doctor-part6.test.ts:49)",
  "countForeignEdges": "out-of-scope:link-reads (member=countForeignEdges; parity=test/engine-parity/link-reads.test.ts:211)",
  "countImageModalityMismatches": "out-of-scope:doctor-pages (member=countImageModalityMismatches; parity=test/engine-parity/doctor-pages.test.ts:293)",
  "countInboundLinks": "out-of-scope:link-reads (member=countInboundLinks; parity=test/engine-parity/a2-referrer-held-contracts.test.ts:91; test/engine-parity/link-reads.test.ts:278; test/engine-parity/link-reads.test.ts:427; test/engine-parity/link-reads.test.ts:474; test/engine-parity/link-reads.test.ts:506)",
  "countLeasePressure": "out-of-scope:jobs-spend (member=countLeasePressure; parity=test/engine-parity/jobs-spend.test.ts:201; test/engine-parity/jobs-spend.test.ts:248)",
  "countLivePages": "out-of-scope:doctor-pages (member=countLivePages; parity=test/engine-parity/doctor-pages.test.ts:215)",
  "countLivePagesInSource": "out-of-scope:entity-reads (member=countLivePagesInSource; parity=test/engine-parity/entity-card-references.test.ts:94; test/engine-parity/entity-card-references.test.ts:111)",
  "countMarkedPages": "out-of-scope:doctor-pages (member=countMarkedPages; parity=test/engine-parity/doctor-pages.test.ts:91)",
  "countMcpRequestLogRows": "out-of-scope:doctor-acc (member=countMcpRequestLogRows; parity=test/engine-parity/doctor-acc.test.ts:226)",
  "countOversizedCorePages": "out-of-scope:doctor-pages (member=countOversizedCorePages; parity=test/engine-parity/doctor-pages.test.ts:108)",
  "countPageRows": "out-of-scope:doctor-pages (member=countPageRows; parity=test/engine-parity/doctor-pages.test.ts:215)",
  "countPageTrustTiers": "out-of-scope:doctor-pages (member=countPageTrustTiers; parity=test/engine-parity/doctor-pages.test.ts:259)",
  "countPagesBySlugPrefix": "out-of-scope:doctor-pages (member=countPagesBySlugPrefix; parity=test/engine-parity/doctor-pages.test.ts:215)",
  "countPagesWithMentionLinks": "out-of-scope:doctor-pages (member=countPagesWithMentionLinks; parity=test/engine-parity/doctor-pages.test.ts:275)",
  "countReferrerRows": "out-of-scope:link-temporal (member=countReferrerRows; parity=test/engine-parity/collate-referrer-ties.test.ts:60; test/engine-parity/entity-card-option-reads.test.ts:363; test/engine-parity/referrer-reads.test.ts:85; test/engine-parity/referrer-reads.test.ts:114; test/engine-parity/referrer-reads.test.ts:163; test/engine-parity/referrer-reads.test.ts:197)",
  "countSubagentMessages": "out-of-scope:jobs-subagent (member=countSubagentMessages; parity=test/engine-parity/jobs-subagent.test.ts:102; test/engine-parity/jobs-subagent.test.ts:129; test/engine-parity/jobs-subagent.test.ts:556)",
  "countTranscriptImportPages": "out-of-scope:doctor-pages (member=countTranscriptImportPages; parity=test/engine-parity/doctor-pages.test.ts:198)",
  "countUnlinkedFactStats": "out-of-scope:facts-doctor (member=countUnlinkedFactStats; parity=test/engine-parity/facts-doctor-part6.test.ts:22; test/engine-parity/facts-doctor-part6.test.ts:38)",
  "countUnverifiedExtractions": "out-of-scope:doctor-pages (member=countUnverifiedExtractions; parity=test/engine-parity/doctor-pages.test.ts:154)",
  "countVisibilityNoncanonicalHolds": "out-of-scope:doctor-brain (member=countVisibilityNoncanonicalHolds; parity=test/engine-parity/doctor-brain.test.ts:127)",
  "countWaitingJobsForNames": "out-of-scope:minion-jobs-health (member=countWaitingJobsForNames; parity=test/engine-parity/jobs-worker-liveness.test.ts:159)",
  "countWakeWatches": "out-of-scope:jobs-wake (member=countWakeWatches; parity=test/engine-parity/jobs-wake.test.ts:272)",
  "countWorldFacts": "out-of-scope:facts-cycle-sites (member=countWorldFacts; parity=test/engine-parity/a2-referrer-held-contracts.test.ts:105)",
  "deferClaimForQuietHours": "out-of-scope:minion-jobs (member=deferClaimForQuietHours; parity=test/engine-parity/jobs-worker-liveness.test.ts:260)",
  "deleteOauthClientRow": "out-of-scope:oauth-revocation (member=deleteOauthClientRow; parity=test/engine-parity/oauth-lifecycle.test.ts:114)",
  "deleteTerminalJob": "out-of-scope:minion-jobs (member=deleteTerminalJob; parity=test/engine-parity/jobs-spend.test.ts:248; test/engine-parity/jobs-subagent.test.ts:556)",
  "entityFeatureCoverage": "out-of-scope:link-reads (member=entityFeatureCoverage; parity=test/engine-parity/link-reads.test.ts:99; test/engine-parity/link-reads.test.ts:151)",
  "entityGraphCoverage": "out-of-scope:link-reads (member=entityGraphCoverage; parity=test/engine-parity/link-reads.test.ts:50)",
  "expireSpendReservations": "out-of-scope:jobs-spend (member=expireSpendReservations; parity=test/engine-parity/jobs-spend.test.ts:152; test/engine-parity/spend-log.test.ts:156; test/engine-parity/spend-log.test.ts:177; test/engine-parity/spend-log.test.ts:265)",
  "failSubagentToolExecution": "out-of-scope:jobs-subagent (member=failSubagentToolExecution; parity=test/engine-parity/jobs-subagent.test.ts:224; test/engine-parity/jobs-subagent.test.ts:250; test/engine-parity/jobs-subagent.test.ts:285; test/engine-parity/jobs-subagent.test.ts:316; test/engine-parity/jobs-subagent.test.ts:365; test/engine-parity/jobs-subagent.test.ts:400; test/engine-parity/jobs-subagent.test.ts:469)",
  "findExactBasenameCandidates": "out-of-scope:entity-reads (member=findExactBasenameCandidates; parity=test/engine-parity/entity-basename.test.ts:52; test/engine-parity/entity-basename.test.ts:98)",
  "findFuzzyEntityCandidates": "out-of-scope:entity-reads (member=findFuzzyEntityCandidates; parity=test/engine-parity/entity-fuzzy.test.ts:57; test/engine-parity/entity-fuzzy.test.ts:91; test/engine-parity/entity-fuzzy.test.ts:109)",
  "hasMcpLogRowsPastWindow": "out-of-scope:doctor-acc (member=hasMcpLogRowsPastWindow; parity=test/engine-parity/doctor-acc.test.ts:226)",
  "hasSubagentToolExecution": "out-of-scope:jobs-subagent (member=hasSubagentToolExecution; parity=test/engine-parity/jobs-subagent.test.ts:316; test/engine-parity/jobs-subagent.test.ts:556)",
  "hasWakeCron": "out-of-scope:jobs-wake (member=hasWakeCron; parity=test/engine-parity/jobs-wake.test.ts:309; test/engine-parity/jobs-wake.test.ts:340)",
  "holdsNotifierLease": "out-of-scope:notifier (member=holdsNotifierLease; parity=test/engine-parity/notifier.test.ts:102)",
  "inboundLinkCoverage": "out-of-scope:link-reads (member=inboundLinkCoverage; parity=test/engine-parity/link-reads.test.ts:50)",
  "insertLeasePressure": "out-of-scope:jobs-spend (member=insertLeasePressure; parity=test/engine-parity/jobs-spend.test.ts:201; test/engine-parity/jobs-spend.test.ts:248)",
  "insertOauthGrantAudit": "out-of-scope:oauth-revocation (member=insertOauthGrantAudit; parity=test/engine-parity/oauth-lifecycle.test.ts:87; test/engine-parity/oauth-lifecycle.test.ts:99; test/engine-parity/oauth-lifecycle.test.ts:114; test/engine-parity/read-shared-revision.test.ts:58)",
  "insertOauthToken": "out-of-scope:access-credentials (member=insertOauthToken; parity=test/engine-parity/admin-counts.test.ts:70; test/engine-parity/oauth-http.test.ts:204; test/engine-parity/oauth-http.test.ts:235; test/engine-parity/oauth-lifecycle.test.ts:74; test/engine-parity/oauth-lifecycle.test.ts:87; test/engine-parity/oauth-lifecycle.test.ts:99; test/engine-parity/oauth-lifecycle.test.ts:114; test/engine-parity/oauth-revocation.test.ts:77; test/engine-parity/oauth-revocation.test.ts:98; test/engine-parity/oauth-revocation.test.ts:116; test/engine-parity/oauth-revocation.test.ts:141)",
  "insertSpendLog": "out-of-scope:spend-log (member=insertSpendLog; parity=test/engine-parity/spend-log.test.ts:335; test/engine-parity/spend-log.test.ts:351)",
  "insertSpendReservation": "out-of-scope:jobs-spend (member=insertSpendReservation; parity=test/engine-parity/jobs-spend.test.ts:106; test/engine-parity/jobs-spend.test.ts:152; test/engine-parity/jobs-spend.test.ts:248; test/engine-parity/spend-log.test.ts:156; test/engine-parity/spend-log.test.ts:177; test/engine-parity/spend-log.test.ts:217; test/engine-parity/spend-log.test.ts:265; test/engine-parity/spend-log.test.ts:276; test/engine-parity/spend-log.test.ts:310; test/engine-parity/spend-log.test.ts:351)",
  "insertSubagentMessage": "out-of-scope:jobs-subagent (member=insertSubagentMessage; parity=test/engine-parity/jobs-subagent.test.ts:102; test/engine-parity/jobs-subagent.test.ts:129; test/engine-parity/jobs-subagent.test.ts:556)",
  "listActiveAccessTokenRows": "out-of-scope:doctor-acc (member=listActiveAccessTokenRows; parity=test/engine-parity/doctor-acc.test.ts:44; test/engine-parity/doctor-acc.test.ts:310)",
  "listActiveOauthClientRows": "out-of-scope:doctor-acc (member=listActiveOauthClientRows; parity=test/engine-parity/doctor-acc.test.ts:44; test/engine-parity/doctor-acc.test.ts:310)",
  "listAttestCredentialRows": "out-of-scope:doctor-acc (member=listAttestCredentialRows; parity=test/engine-parity/doctor-acc.test.ts:44; test/engine-parity/doctor-acc.test.ts:310)",
  "listAudienceMemberIds": "out-of-scope:doctor-acc (member=listAudienceMemberIds; parity=test/engine-parity/doctor-acc.test.ts:44)",
  "listBracketPathPages": "out-of-scope:doctor-pages (member=listBracketPathPages; parity=test/engine-parity/doctor-pages.test.ts:334)",
  "listCheckpointBlockedSources": "out-of-scope:doctor-checkpoints (member=listCheckpointBlockedSources; parity=test/engine-parity/doctor-checkpoints.test.ts:41; test/engine-parity/doctor-checkpoints.test.ts:213)",
  "listContentBlockedReceipts": "out-of-scope:doctor-brain (member=listContentBlockedReceipts; parity=test/engine-parity/doctor-brain.test.ts:127)",
  "listContentHashDuplicates": "out-of-scope:doctor-pages (member=listContentHashDuplicates; parity=test/engine-parity/doctor-pages.test.ts:177)",
  "listDanglingFederatedReads": "out-of-scope:doctor-acc (member=listDanglingFederatedReads; parity=test/engine-parity/doctor-acc.test.ts:44)",
  "listDurableManagedSyncFailureKeys": "out-of-scope:doctor-sync (member=listDurableManagedSyncFailureKeys; parity=test/engine-parity/doctor-sync.test.ts:33; test/engine-parity/doctor-sync.test.ts:50)",
  "listFactWithdrawalKeys": "out-of-scope:trust-withdrawals (member=listFactWithdrawalKeys; parity=test/engine-parity/collate-engine-sql.test.ts:273)",
  "listFactsAbsorbFailureGroups": "out-of-scope:doctor-checkpoints (member=listFactsAbsorbFailureGroups; parity=test/engine-parity/doctor-checkpoints.test.ts:112)",
  "listFactsPageBodies": "out-of-scope:doctor-pages (member=listFactsPageBodies; parity=test/engine-parity/doctor-pages.test.ts:314)",
  "listFreshnessTargets": "out-of-scope:sync-status-reads (member=listFreshnessTargets; parity=test/engine-parity/managed-sync-pass-on-rust.test.ts:243)",
  "listHeldManagedAtomRows": "out-of-scope:doctor-checkpoints (member=listHeldManagedAtomRows; parity=test/engine-parity/doctor-checkpoints.test.ts:41; test/engine-parity/doctor-checkpoints.test.ts:345)",
  "listInterimStoredObjectCounts": "out-of-scope:doctor-brain (member=listInterimStoredObjectCounts; parity=test/engine-parity/doctor-brain.test.ts:53)",
  "listJunkEntityHubs": "out-of-scope:link-reads (member=listJunkEntityHubs; parity=test/engine-parity/collate-engine-sql.test.ts:426; test/engine-parity/collate-ties.test.ts:39; test/engine-parity/link-reads.test.ts:164)",
  "listLinkEndpointPages": "out-of-scope:link-reads (member=listLinkEndpointPages; parity=test/engine-parity/link-reads.test.ts:316)",
  "listLinkPageMetadata": "out-of-scope:cli-import-reads (member=listLinkPageMetadata; parity=test/engine-parity/collate-engine-sql.test.ts:363)",
  "listLiveManagedSyncPassRows": "out-of-scope:doctor-checkpoints (member=listLiveManagedSyncPassRows; parity=test/engine-parity/doctor-checkpoints.test.ts:41; test/engine-parity/doctor-checkpoints.test.ts:272)",
  "listLivePageSummaries": "out-of-scope:link-reads (member=listLivePageSummaries; parity=test/engine-parity/link-reads.test.ts:248; test/engine-parity/link-reads.test.ts:474)",
  "listManagedSyncBacklogHeaders": "out-of-scope:doctor-checkpoints (member=listManagedSyncBacklogHeaders; parity=test/engine-parity/doctor-checkpoints.test.ts:41; test/engine-parity/doctor-checkpoints.test.ts:213)",
  "listManagedSyncCursorFailureRows": "out-of-scope:doctor-sync (member=listManagedSyncCursorFailureRows; parity=test/engine-parity/doctor-sync.test.ts:33; test/engine-parity/doctor-sync.test.ts:50)",
  "listManagedSyncOrphanRowsets": "out-of-scope:doctor-sync (member=listManagedSyncOrphanRowsets; parity=test/engine-parity/doctor-sync.test.ts:33; test/engine-parity/doctor-sync.test.ts:50)",
  "listManagedSyncPassStops": "out-of-scope:doctor-checkpoints (member=listManagedSyncPassStops; parity=test/engine-parity/doctor-checkpoints.test.ts:41; test/engine-parity/doctor-checkpoints.test.ts:213)",
  "listNameVariantCandidates": "out-of-scope:entity-reads (member=listNameVariantCandidates; parity=test/engine-parity/entity-read-a2-contracts.test.ts:89; test/engine-parity/entity-variants.test.ts:99; test/engine-parity/person-duplicates.test.ts:74; test/engine-parity/person-duplicates.test.ts:135)",
  "listNameVariantCardCandidates": "out-of-scope:entity-reads (member=listNameVariantCardCandidates; parity=test/engine-parity/entity-read-a2-contracts.test.ts:129; test/engine-parity/entity-variants.test.ts:57; test/engine-parity/entity-variants.test.ts:75; test/engine-parity/entity-variants.test.ts:87)",
  "listOauthClientAuthShapes": "out-of-scope:doctor-acc (member=listOauthClientAuthShapes; parity=test/engine-parity/doctor-acc.test.ts:44)",
  "listOauthGrantAudit": "out-of-scope:client-grants (member=listOauthGrantAudit; parity=test/engine-parity/oauth-lifecycle.test.ts:74; test/engine-parity/oauth-lifecycle.test.ts:87; test/engine-parity/oauth-lifecycle.test.ts:99; test/engine-parity/oauth-lifecycle.test.ts:114)",
  "listOpenIdentityDowngrades": "out-of-scope:doctor-checkpoints (member=listOpenIdentityDowngrades; parity=test/engine-parity/doctor-checkpoints.test.ts:41; test/engine-parity/doctor-checkpoints.test.ts:309)",
  "listOrphanBindingRows": "out-of-scope:doctor-persistence (member=listOrphanBindingRows; parity=test/engine-parity/persistence-binding-reads.test.ts:66)",
  "listOrphanConnectorCheckpoints": "out-of-scope:repair-bookkeeping (member=listOrphanConnectorCheckpoints; parity=test/engine-parity/doctor-brain.test.ts:127)",
  "listOrphanWorkspaceSources": "out-of-scope:doctor-acc (member=listOrphanWorkspaceSources; parity=test/engine-parity/doctor-acc.test.ts:254)",
  "listOversizedPages": "out-of-scope:doctor-pages (member=listOversizedPages; parity=test/engine-parity/doctor-pages.test.ts:44)",
  "listOwnerBindings": "out-of-scope:doctor-persistence (member=listOwnerBindings; parity=test/engine-parity/persistence-binding-reads.test.ts:110)",
  "listPagesReadByNobody": "out-of-scope:doctor-join (member=listPagesReadByNobody; parity=test/engine-parity/doctor-join-checks.test.ts:62)",
  "listPagesTitledIn": "out-of-scope:link-reads (member=listPagesTitledIn; parity=test/engine-parity/collate-engine-sql.test.ts:418; test/engine-parity/entity-anchor-reads.test.ts:40; test/engine-parity/entity-anchor-reads.test.ts:66; test/engine-parity/link-reads.test.ts:360; test/engine-parity/link-reads.test.ts:399; test/engine-parity/link-reads.test.ts:474)",
  "listPassAdmittedReceipts": "out-of-scope:doctor-brain (member=listPassAdmittedReceipts; parity=test/engine-parity/doctor-brain.test.ts:127; test/engine-parity/doctor-brain.test.ts:143)",
  "listPrivilegedDcrClients": "out-of-scope:doctor-acc (member=listPrivilegedDcrClients; parity=test/engine-parity/doctor-acc.test.ts:44)",
  "listRawOnlyRules": "out-of-scope:doctor-acc (member=listRawOnlyRules; parity=test/engine-parity/doctor-acc.test.ts:44; test/engine-parity/doctor-acc.test.ts:273)",
  "listRecentLeasePressure": "out-of-scope:jobs-spend (member=listRecentLeasePressure; parity=test/engine-parity/jobs-spend.test.ts:201; test/engine-parity/jobs-spend.test.ts:248)",
  "listRecordMetadataRows": "out-of-scope:link-temporal (member=listRecordMetadataRows; parity=test/engine-parity/collate-engine-sql.test.ts:439)",
  "listReferrerTargetSources": "out-of-scope:link-temporal (member=listReferrerTargetSources; parity=test/engine-parity/referrer-reads.test.ts:85; test/engine-parity/referrer-reads.test.ts:163; test/engine-parity/referrer-reads.test.ts:197)",
  "listRulePagesReadByNobody": "out-of-scope:doctor-join (member=listRulePagesReadByNobody; parity=test/engine-parity/doctor-join-checks.test.ts:62)",
  "listRunningClaimOwners": "out-of-scope:doctor-persistence (member=listRunningClaimOwners; parity=test/engine-parity/managed-recovery-on-rust.test.ts:284)",
  "listScraperJunkCandidates": "out-of-scope:doctor-pages (member=listScraperJunkCandidates; parity=test/engine-parity/doctor-pages.test.ts:64)",
  "listSlugPathCandidates": "out-of-scope:doctor-pages (member=listSlugPathCandidates; parity=test/engine-parity/doctor-pages.test.ts:353)",
  "listSourceBindingsForMovement": "out-of-scope:doctor-persistence (member=listSourceBindingsForMovement; parity=test/engine-parity/writer-status.test.ts:140)",
  "listSubagentMessages": "out-of-scope:jobs-subagent (member=listSubagentMessages; parity=test/engine-parity/jobs-subagent.test.ts:102; test/engine-parity/jobs-subagent.test.ts:556)",
  "listSubagentOneshotLedger": "out-of-scope:jobs-subagent (member=listSubagentOneshotLedger; parity=test/engine-parity/jobs-subagent.test.ts:316)",
  "listSubagentPutPageSlugs": "out-of-scope:jobs-subagent (member=listSubagentPutPageSlugs; parity=test/engine-parity/jobs-subagent.test.ts:400; test/engine-parity/jobs-subagent.test.ts:448)",
  "listSubagentPutPageWrites": "out-of-scope:jobs-subagent (member=listSubagentPutPageWrites; parity=test/engine-parity/jobs-subagent.test.ts:400; test/engine-parity/jobs-subagent.test.ts:448)",
  "listSubagentRetainedPutPages": "out-of-scope:jobs-subagent (member=listSubagentRetainedPutPages; parity=test/engine-parity/jobs-subagent.test.ts:400)",
  "listSubagentStagedPages": "out-of-scope:jobs-subagent (member=listSubagentStagedPages; parity=test/engine-parity/jobs-subagent.test.ts:469)",
  "listSubagentTimelineAppendCalls": "out-of-scope:jobs-subagent (member=listSubagentTimelineAppendCalls; parity=test/engine-parity/jobs-subagent.test.ts:500)",
  "listSubagentToolExecutions": "out-of-scope:jobs-subagent (member=listSubagentToolExecutions; parity=test/engine-parity/jobs-subagent.test.ts:141; test/engine-parity/jobs-subagent.test.ts:171; test/engine-parity/jobs-subagent.test.ts:187; test/engine-parity/jobs-subagent.test.ts:204; test/engine-parity/jobs-subagent.test.ts:224; test/engine-parity/jobs-subagent.test.ts:250; test/engine-parity/jobs-subagent.test.ts:285; test/engine-parity/jobs-subagent.test.ts:556)",
  "listSubagentWriteOutcomes": "out-of-scope:jobs-subagent (member=listSubagentWriteOutcomes; parity=test/engine-parity/jobs-subagent.test.ts:316)",
  "listUnfinishedManagedSyncCursors": "out-of-scope:doctor-checkpoints (member=listUnfinishedManagedSyncCursors; parity=test/engine-parity/doctor-checkpoints.test.ts:41; test/engine-parity/doctor-checkpoints.test.ts:213)",
  "listUnretiredPagesBySlugPattern": "out-of-scope:entity-reads (member=listUnretiredPagesBySlugPattern; parity=test/engine-parity/person-duplicates.test.ts:55; test/engine-parity/person-duplicates.test.ts:135)",
  "listVisibilityCandidatePages": "out-of-scope:doctor-brain (member=listVisibilityCandidatePages; parity=test/engine-parity/doctor-brain.test.ts:100)",
  "listVisibleNameVariantCandidates": "out-of-scope:entity-reads (member=listVisibleNameVariantCandidates; parity=test/engine-parity/entity-read-a2-contracts.test.ts:103; test/engine-parity/entity-variants.test.ts:99)",
  "listVolunteerChannels": "out-of-scope:doctor-acc (member=listVolunteerChannels; parity=test/engine-parity/doctor-acc.test.ts:44)",
  "listWakeCrons": "out-of-scope:jobs-wake (member=listWakeCrons; parity=test/engine-parity/jobs-wake.test.ts:309)",
  "listWorktreeIds": "out-of-scope:doctor-persistence (member=listWorktreeIds; parity=test/engine-parity/persistence-binding-reads.test.ts:93)",
  "markSpendUsageUnknown": "out-of-scope:jobs-spend (member=markSpendUsageUnknown; parity=test/engine-parity/jobs-spend.test.ts:152; test/engine-parity/spend-log.test.ts:217)",
  "originIndexPresent": "out-of-scope:doctor-acc (member=originIndexPresent; parity=test/engine-parity/doctor-acc.test.ts:92)",
  "probeSlugSources": "out-of-scope:doctor-pages (member=probeSlugSources; parity=test/engine-parity/doctor-pages.test.ts:381)",
  "readClientBudgetUsd": "out-of-scope:spend-log (member=readClientBudgetUsd; parity=test/engine-parity/spend-log.test.ts:235)",
  "readDoctorLastKnown": "out-of-scope:doctor-checkpoints (member=readDoctorLastKnown; parity=test/engine-parity/doctor-checkpoints.test.ts:41; test/engine-parity/doctor-checkpoints.test.ts:75)",
  "readEntityCardRows": "out-of-scope:entity-reads (member=readEntityCardRows; parity=test/engine-parity/entity-card-option-reads.test.ts:309; test/engine-parity/entity-card-references.test.ts:94; test/engine-parity/entity-card-references.test.ts:111; test/engine-parity/entity-names-siblings.test.ts:27; test/engine-parity/entity-read-a2-contracts.test.ts:70)",
  "readEntityInboundEdges": "out-of-scope:link-reads (member=readEntityInboundEdges; parity=test/engine-parity/a2-referrer-held-contracts.test.ts:91; test/engine-parity/link-reads.test.ts:427)",
  "readExtractRollup7d": "out-of-scope:doctor-derived (member=readExtractRollup7d; parity=test/engine-parity/facts-doctor-part6.test.ts:70)",
  "readGroupSpendTotals": "out-of-scope:spend-log (member=readGroupSpendTotals; parity=test/engine-parity/spend-log.test.ts:276; test/engine-parity/spend-log.test.ts:310)",
  "readHeldCoverageRows": "out-of-scope:persistence-journal (member=readHeldCoverageRows; parity=test/engine-parity/git-holds.test.ts:51)",
  "readHeldPageRows": "out-of-scope:persistence-journal (member=readHeldPageRows; parity=test/engine-parity/a2-referrer-held-contracts.test.ts:69; test/engine-parity/git-holds.test.ts:51)",
  "readImagePageCoverage": "out-of-scope:doctor-pages (member=readImagePageCoverage; parity=test/engine-parity/doctor-pages.test.ts:293)",
  "readJobInsight": "out-of-scope:jobs-insight (member=readJobInsight; parity=test/engine-parity/jobs-insight.test.ts:113; test/engine-parity/jobs-insight.test.ts:166)",
  "readJobSpendTree": "out-of-scope:jobs-spend (member=readJobSpendTree; parity=test/engine-parity/jobs-spend.test.ts:106; test/engine-parity/jobs-spend.test.ts:248)",
  "readLatestConnectorReceipt": "out-of-scope:doctor-checkpoints (member=readLatestConnectorReceipt; parity=test/engine-parity/doctor-checkpoints.test.ts:98)",
  "readLiveSlugs": "out-of-scope:entity-reads (member=readLiveSlugs; parity=test/engine-parity/resolve-reads.test.ts:44)",
  "readLiveSyncJobId": "out-of-scope:applied-watermark-reads (member=readLiveSyncJobId; parity=test/engine-parity/writer-status.test.ts:140)",
  "readManagedSyncPassRow": "out-of-scope:doctor-checkpoints (member=readManagedSyncPassRow; parity=test/engine-parity/doctor-checkpoints.test.ts:41; test/engine-parity/doctor-checkpoints.test.ts:272)",
  "readMcpRequestLogBytes": "out-of-scope:doctor-acc (member=readMcpRequestLogBytes; parity=test/engine-parity/doctor-acc.test.ts:226)",
  "readMentionIndexStatus": "out-of-scope:entity-reads (member=readMentionIndexStatus; parity=test/engine-parity/entity-card-references.test.ts:94; test/engine-parity/entity-card-references.test.ts:111)",
  "readNamedEntitySlugs": "out-of-scope:entity-reads (member=readNamedEntitySlugs; parity=test/engine-parity/collate-engine-sql.test.ts:220; test/engine-parity/resolve-reads.test.ts:218)",
  "readOldestPageCreatedAt": "out-of-scope:doctor-pages (member=readOldestPageCreatedAt; parity=test/engine-parity/doctor-pages.test.ts:243)",
  "readOldestSourceCreatedAt": "out-of-scope:doctor-brain (member=readOldestSourceCreatedAt; parity=test/engine-parity/doctor-brain.test.ts:81)",
  "readPrefixCandidates": "out-of-scope:entity-reads (member=readPrefixCandidates; parity=test/engine-parity/collate-engine-sql.test.ts:220; test/engine-parity/entity-read-a2-contracts.test.ts:146; test/engine-parity/resolve-reads.test.ts:132)",
  "readPrefixDirs": "out-of-scope:entity-reads (member=readPrefixDirs; parity=test/engine-parity/resolve-reads.test.ts:180)",
  "readPrefixTitleMatches": "out-of-scope:entity-reads (member=readPrefixTitleMatches; parity=test/engine-parity/resolve-reads.test.ts:196)",
  "readRawProvenanceGaps": "out-of-scope:doctor-pages (member=readRawProvenanceGaps; parity=test/engine-parity/doctor-pages.test.ts:123)",
  "readReferrerGroupRows": "out-of-scope:link-temporal (member=readReferrerGroupRows; parity=test/engine-parity/a2-referrer-held-contracts.test.ts:40; test/engine-parity/collate-referrer-ties.test.ts:76; test/engine-parity/entity-card-option-reads.test.ts:363; test/engine-parity/entity-card-references.test.ts:94; test/engine-parity/entity-card-references.test.ts:111)",
  "readReferrerPageDetails": "out-of-scope:link-temporal (member=readReferrerPageDetails; parity=test/engine-parity/entity-card-option-reads.test.ts:363; test/engine-parity/entity-card-references.test.ts:94; test/engine-parity/entity-card-references.test.ts:111)",
  "readReferrerRecordCandidates": "out-of-scope:link-temporal (member=readReferrerRecordCandidates; parity=test/engine-parity/a2-referrer-held-contracts.test.ts:40; test/engine-parity/collate-referrer-ties.test.ts:82; test/engine-parity/entity-card-option-reads.test.ts:363; test/engine-parity/referrer-reads.test.ts:139)",
  "readReferrerRecordPages": "out-of-scope:link-temporal (member=readReferrerRecordPages; parity=test/engine-parity/a2-referrer-held-contracts.test.ts:40; test/engine-parity/collate-referrer-ties.test.ts:82; test/engine-parity/entity-card-option-reads.test.ts:363; test/engine-parity/referrer-reads.test.ts:139)",
  "readReferrerRows": "out-of-scope:link-temporal (member=readReferrerRows; parity=test/engine-parity/collate-referrer-ties.test.ts:60; test/engine-parity/entity-card-option-reads.test.ts:363; test/engine-parity/referrer-reads.test.ts:85; test/engine-parity/referrer-reads.test.ts:114; test/engine-parity/referrer-reads.test.ts:163; test/engine-parity/referrer-reads.test.ts:197)",
  "readReferrerTargetCounts": "out-of-scope:link-temporal (member=readReferrerTargetCounts; parity=test/engine-parity/a2-referrer-held-contracts.test.ts:40; test/engine-parity/collate-referrer-ties.test.ts:82; test/engine-parity/entity-card-option-reads.test.ts:363; test/engine-parity/referrer-reads.test.ts:139)",
  "readReferrerTypes": "out-of-scope:link-temporal (member=readReferrerTypes; parity=test/engine-parity/referrer-reads.test.ts:197)",
  "readSoakCounterRows": "out-of-scope:doctor-checkpoints (member=readSoakCounterRows; parity=test/engine-parity/doctor-checkpoints.test.ts:41)",
  "readSourceMovementRows": "out-of-scope:applied-watermark-reads (member=readSourceMovementRows; parity=test/engine-parity/writer-status.test.ts:140)",
  "readTrigramCandidates": "out-of-scope:entity-reads (member=readTrigramCandidates; parity=test/engine-parity/collate-engine-sql.test.ts:220; test/engine-parity/entity-read-a2-contracts.test.ts:171; test/engine-parity/resolve-reads.test.ts:94)",
  "readVisibleVariantPages": "out-of-scope:entity-reads (member=readVisibleVariantPages; parity=test/engine-parity/entity-read-a2-contracts.test.ts:115)",
  "readWakeDoctor": "out-of-scope:jobs-wake (member=readWakeDoctor; parity=test/engine-parity/jobs-wake.test.ts:272; test/engine-parity/jobs-wake.test.ts:369; test/engine-parity/jobs-wake.test.ts:590)",
  "recordSubagentToolExecutions": "out-of-scope:jobs-subagent (member=recordSubagentToolExecutions; parity=test/engine-parity/jobs-subagent.test.ts:141; test/engine-parity/jobs-subagent.test.ts:171; test/engine-parity/jobs-subagent.test.ts:187; test/engine-parity/jobs-subagent.test.ts:204; test/engine-parity/jobs-subagent.test.ts:250; test/engine-parity/jobs-subagent.test.ts:285; test/engine-parity/jobs-subagent.test.ts:316; test/engine-parity/jobs-subagent.test.ts:365; test/engine-parity/jobs-subagent.test.ts:400; test/engine-parity/jobs-subagent.test.ts:448; test/engine-parity/jobs-subagent.test.ts:469; test/engine-parity/jobs-subagent.test.ts:500; test/engine-parity/jobs-subagent.test.ts:556)",
  "recordTakeHoldersUsed": "out-of-scope:takes-reads (member=recordTakeHoldersUsed; parity=test/engine-parity/takes-prepare.test.ts:103; test/engine-parity/takes-prepare.test.ts:114; test/engine-parity/takes-prepare.test.ts:123; test/engine-parity/takes-prepare.test.ts:135; test/engine-parity/takes-prepare.test.ts:146)",
  "recordWakeCronRun": "out-of-scope:jobs-wake (member=recordWakeCronRun; parity=test/engine-parity/jobs-wake.test.ts:309; test/engine-parity/jobs-wake.test.ts:369; test/engine-parity/jobs-wake.test.ts:484)",
  "releaseClaimForPause": "out-of-scope:minion-jobs (member=releaseClaimForPause; parity=test/engine-parity/jobs-worker-liveness.test.ts:226)",
  "removeWakeCron": "out-of-scope:jobs-wake (member=removeWakeCron; parity=test/engine-parity/jobs-wake.test.ts:340)",
  "replaceSourceConfig": "out-of-scope:client-grants (member=replaceSourceConfig; parity=test/engine-parity/source-federate-writes.test.ts:61; test/engine-parity/source-federate-writes.test.ts:85; test/engine-parity/source-federate-writes.test.ts:116)",
  "reserveClientSpend": "out-of-scope:spend-log (member=reserveClientSpend; parity=test/engine-parity/delegated-grant.test.ts:70; test/engine-parity/spend-log.test.ts:115; test/engine-parity/spend-log.test.ts:135; test/engine-parity/spend-log.test.ts:156; test/engine-parity/spend-log.test.ts:177; test/engine-parity/spend-log.test.ts:217; test/engine-parity/spend-log.test.ts:235; test/engine-parity/spend-log.test.ts:265)",
  "reserveGroupSpend": "out-of-scope:spend-log (member=reserveGroupSpend; parity=test/engine-parity/spend-log.test.ts:177; test/engine-parity/spend-log.test.ts:276)",
  "setOauthClientRevision": "out-of-scope:oauth-revocation (member=setOauthClientRevision; parity=test/engine-parity/oauth-lifecycle.test.ts:87; test/engine-parity/oauth-lifecycle.test.ts:99; test/engine-parity/read-shared-revision.test.ts:58)",
  "settleSpendReservation": "out-of-scope:jobs-spend (member=settleSpendReservation; parity=test/engine-parity/jobs-spend.test.ts:106; test/engine-parity/jobs-spend.test.ts:152; test/engine-parity/jobs-spend.test.ts:248; test/engine-parity/spend-log.test.ts:310)",
  "settleSpendWithLog": "out-of-scope:spend-log (member=settleSpendWithLog; parity=test/engine-parity/spend-log.test.ts:115; test/engine-parity/spend-log.test.ts:156; test/engine-parity/spend-log.test.ts:217; test/engine-parity/spend-log.test.ts:276; test/engine-parity/spend-log.test.ts:310; test/engine-parity/spend-log.test.ts:351)",
  "stampTakeResolvedAt": "out-of-scope:takes-reads (member=stampTakeResolvedAt; parity=test/engine-parity/takes-prepare.test.ts:123)",
  "startSubagentToolExecution": "out-of-scope:jobs-subagent (member=startSubagentToolExecution; parity=test/engine-parity/jobs-subagent.test.ts:204; test/engine-parity/jobs-subagent.test.ts:224; test/engine-parity/jobs-subagent.test.ts:556)",
  "summarizeSubagentToolExecutions": "out-of-scope:jobs-subagent (member=summarizeSubagentToolExecutions; parity=test/engine-parity/jobs-subagent.test.ts:365)",
  "updateOauthClientBudget": "out-of-scope:spend-log (member=updateOauthClientBudget; parity=test/engine-parity/spend-log.test.ts:235)",
  "upsertExtractRollupDay": "out-of-scope:extract-bookkeeping (member=upsertExtractRollupDay; parity=test/engine-parity/facts-doctor-part6.test.ts:70)",
  "upsertFactRelinkAttempt": "out-of-scope:fact-relink-attempts (member=upsertFactRelinkAttempt; parity=test/engine-parity/facts-doctor-part6.test.ts:38; test/engine-parity/facts-doctor-part6.test.ts:49)",
  "upsertWantedMarker": "out-of-scope:notifier (member=upsertWantedMarker; parity=test/engine-parity/notifier.test.ts:50)",
  "writeDoctorLastKnown": "out-of-scope:doctor-checkpoints (member=writeDoctorLastKnown; parity=test/engine-parity/doctor-checkpoints.test.ts:75)",
  "writeManualLinkTransitions": "out-of-scope:link-temporal (member=writeManualLinkTransitions; parity=test/engine-parity/migrate-engine-source.test.ts:101; test/engine-parity/migrate-engine-source.test.ts:130)",
  "writeNotifierCoverage": "out-of-scope:notifier (member=writeNotifierCoverage; parity=test/engine-parity/notifier-freshness.test.ts:46; test/engine-parity/notifier-freshness.test.ts:96; test/engine-parity/notifier-freshness.test.ts:132)",
  "writeNotifierState": "out-of-scope:notifier (member=writeNotifierState; parity=test/engine-parity/notifier-freshness.test.ts:46; test/engine-parity/notifier-freshness.test.ts:96)",

  // Six manifest Part 6 members verified on all three engines.
  "advanceSourceCommit": "out-of-scope:part6-typed-member (member=advanceSourceCommit; parity=test/engine-parity/brief-reads.test.ts)",
  "applyLinkTemporalRows": "out-of-scope:part6-typed-member (member=applyLinkTemporalRows; parity=test/engine-parity/valid-time-member-reads.test.ts)",
  "findActiveAccessTokens": "out-of-scope:part6-typed-member (member=findActiveAccessTokens; parity=test/engine-parity/credential-grant-writes.test.ts)",
  "linkRelationshipKeysForOrigin": "out-of-scope:part6-typed-member (member=linkRelationshipKeysForOrigin; parity=test/engine-parity/valid-time-member-reads.test.ts)",
  "readSourceLastCommit": "out-of-scope:part6-typed-member (member=readSourceLastCommit; parity=test/engine-parity/brief-reads.test.ts)",
  "writeLinkRelationshipState": "out-of-scope:part6-typed-member (member=writeLinkRelationshipState; parity=test/engine-parity/other-read-a2-contracts.test.ts)",

};

/** Every own member of PostgresEngine.prototype (methods + accessors), sorted. */
export function prototypeMembers(): string[] {
  return Object.getOwnPropertyNames(PostgresEngine.prototype).sort();
}

// ─── canned rows ────────────────────────────────────────────────────────

const INCARNATION = '00000000-0000-4000-8000-000000000001';
const REVISION = '00000000-0000-4000-8000-00000000000a';
const EPOCH = new Date(0);
export const PAGE_ROW = {
  id: 1, source_id: 'default', slug: 'people/alice-example', type: 'person', page_kind: 'markdown',
  title: 'Alice Example', compiled_truth: 'Alice Example body.', timeline: '', frontmatter: {},
  content_hash: 'hash-1', created_at: EPOCH, updated_at: EPOCH, deleted_at: null,
  knowledge_revision: REVISION, text_projection_revision: REVISION, effective_date: null, effective_date_source: null,
  import_filename: null, source_kind: null, source_uri: null, ingested_via: null, ingested_at: null,
  updated_at_iso: '1970-01-01T00:00:00.000000Z',
};

type Rule = [RegExp, unknown[] | (() => unknown[])];

/** Rows every case gets unless it overrides the pattern. Order matters (first match wins). */
const DEFAULT_RULES: Rule[] = [
  [/FROM sources WHERE id=\$1 FOR SHARE/, [{ incarnation: INCARNATION }]],
  [/AS snapshot_withdrawals/, [{ ...PAGE_ROW, source_incarnation: INCARNATION, snapshot_tags: [], snapshot_withdrawals: [], fingerprint_body: '', fingerprint_timeline: '' }]],
  [/current_setting\('app\.scopes', true\) AS scopes/, [{ scopes: '*' }]],
  [/^SHOW enable_seqscan$/, [{ enable_seqscan: 'on' }]],
  // The chunk-read manifest probe (safe-chunks.ts chunkManifestReads) as the owning role answers it.
  [/chunk-visibility-ok: whether any chunk row of a segmented body exists/, [{ readable: true, segmented: false }]],
  [/^SHOW statement_timeout$/, [{ statement_timeout: '0' }]],
];

export interface SqlCase {
  method: string;
  /** Named option variant; `default` is the no-options call. */
  variant: string;
  run: (engine: any) => Promise<unknown>;
  /** Extra canned-row rules, checked before the defaults. */
  rows?: Rule[];
}

export function responderFor(rules: Rule[] = []): Responder {
  const all = [...rules, ...DEFAULT_RULES];
  return (stmt: RecordedStatement) => {
    for (const [re, rows] of all) {
      if (re.test(stmt.text)) return typeof rows === 'function' ? rows() : rows;
    }
    return undefined;
  };
}

/** A fresh PostgresEngine wired to a fresh fake (same seam as test/postgres-engine-rls-scope.test.ts). */
export function makeEngineWithFake(rules?: Rule[]): { engine: any; fake: FakeSql } {
  const fake = makeFakeSql(responderFor(rules));
  const engine = new PostgresEngine() as any;
  engine._sql = fake.sql;
  engine._connectionStyle = 'instance';
  return { engine, fake };
}

export interface CaseCapture {
  method: string;
  variant: string;
  trace: FakeSql['trace'];
  result?: string;
  error?: string;
}

/**
 * Pin every process-global input the captured SQL depends on, so a capture is
 * identical whichever test files share the shard process: SQL-shaping env
 * vars, the cached FTS language, and the AI gateway (upsertChunks only issues
 * its `embedding_model` config read when the gateway has no model). The
 * gateway is reset to the preload baseline afterwards.
 */
export async function withPinnedSqlEnvironment<T>(rlsScopeBinding: '1' | undefined, fn: () => Promise<T>): Promise<T> {
  return withEnv({
    GBRAIN_RLS_SCOPE_BINDING: rlsScopeBinding,
    GBRAIN_FTS_LANGUAGE: undefined,
    GBRAIN_SOURCE_BOOST: undefined,
    GBRAIN_SEARCH_EXCLUDE: undefined,
    GBRAIN_REMOTE_PRIVATE_PAGES: undefined,
  }, async () => {
    resetFtsLanguageCache();
    configureGateway({ embedding_model: LEGACY_EMBEDDING_CONFIG.embedding_model, embedding_dimensions: LEGACY_EMBEDDING_CONFIG.embedding_dimensions, env: {} });
    try {
      return await fn();
    } finally {
      resetGateway();
      resetFtsLanguageCache();
    }
  });
}

export async function runCase(c: SqlCase): Promise<CaseCapture> {
  const { engine, fake } = makeEngineWithFake(c.rows);
  try {
    await c.run(engine);
    return { method: c.method, variant: c.variant, trace: fake.trace };
  } catch (e) {
    return { method: c.method, variant: c.variant, trace: fake.trace, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
}

// ─── the catalog ────────────────────────────────────────────────────────

const SLUG = 'people/alice-example';
const SLUG2 = 'companies/acme-example';
const SRC = 'src-a';
const SRCS = ['src-a', 'src-b'];
const EMB = new Float32Array([0.1, 0.2, 0.3]);
const page = { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example body.', timeline: '', frontmatter: { tags: [] } };
const pageRet: Rule = [/^\s*(?:WITH ins AS \(\s*)?INSERT INTO pages \(source_id, slug/, [PAGE_ROW]];
const pageId: Rule = [/SELECT id FROM pages/i, [{ id: 1 }]];
/** The sealing chunk insert stamps the page's chunker version and needs the page row back. */
const sealedPage: Rule = [/UPDATE pages SET chunker_version/, [{ id: 1 }]];

function variants(method: string, list: Array<[string, (e: any) => Promise<unknown>, Rule[]?]>): SqlCase[] {
  return list.map(([variant, run, rows]) => ({ method, variant, run, rows }));
}

export const SQL_CASES: SqlCase[] = [
  ...variants('lockSourceRow', [['default', (e) => e.lockSourceRow(SRC)]]),
  ...variants('readSourceRow', [['default', (e) => e.readSourceRow(SRC)]]),
  // ── pages ──
  ...variants('getPage', [
    ['default', (e) => e.getPage(SLUG)],
    ['sourceId', (e) => e.getPage(SLUG, { sourceId: SRC })],
    ['sourceIds', (e) => e.getPage(SLUG, { sourceIds: SRCS })],
    ['includeDeleted', (e) => e.getPage(SLUG, { includeDeleted: true })],
  ]),
  ...variants('readPageSnapshot', [
    ['default', (e) => e.readPageSnapshot(SLUG)],
    ['sourceId', (e) => e.readPageSnapshot(SLUG, { sourceId: SRC })],
  ]),
  ...variants('readPageSnapshotsBatch', [
    ['default', (e) => e.readPageSnapshotsBatch([{ slug: SLUG, sourceId: SRC }, { slug: SLUG2, sourceId: SRC }])],
  ]),
  ...variants('lockPageKeys', [
    ['default', (e) => e.transaction((tx: any) => tx.lockPageKeys([{ sourceId: SRC, slug: SLUG }]))],
  ]),
  ...variants('findDuplicatePage', [
    ['default', (e) => e.findDuplicatePage(SRC, { hash: 'hash-1' }), [[/FROM pages/, [{ id: 1, slug: SLUG }]]]],
  ]),
  ...variants('findDuplicatePages', [
    ['default', (e) => e.findDuplicatePages(SRC, [{ hash: 'hash-1' }, { hash: 'hash-2', frontmatterId: 'fm-1', excludeSlug: SLUG }])],
  ]),
  ...variants('putPage', [
    ['default', (e) => e.putPage(SLUG, page), [pageRet]],
    ['blankBody', (e) => e.putPage(SLUG, { ...page, compiled_truth: '' }), [pageRet]],
    ['expectedRevision', (e) => e.putPage(SLUG, page, { expectedRevision: REVISION }), [pageRet]],
  ]),
  ...variants('deletePage', [['default', (e) => e.deletePage(SLUG)]]),
  ...variants('deletePages', [['default', (e) => e.deletePages([SLUG, SLUG2], { sourceId: SRC })]]),
  ...variants('resolveSlugsByPaths', [['default', (e) => e.resolveSlugsByPaths(['people/alice-example.md'], { sourceId: SRC })]]),
  ...variants('softDeletePage', [
    ['default', (e) => e.softDeletePage(SLUG)],
    ['sourceId', (e) => e.softDeletePage(SLUG, { sourceId: SRC })],
  ]),
  ...variants('softDeletePages', [['default', (e) => e.softDeletePages([SLUG], { sourceId: SRC })]]),
  ...variants('restorePage', [
    ['default', (e) => e.restorePage(SLUG)],
    ['sourceId', (e) => e.restorePage(SLUG, { sourceId: SRC })],
  ]),
  ...variants('purgeDeletedPages', [
    ['default', (e) => e.purgeDeletedPages(72)],
    ['dryRun', (e) => e.purgeDeletedPages(72, { dryRun: true })],
  ]),
  ...variants('refreshPageBody', [['default', (e) => e.refreshPageBody(SLUG, SRC, 'body', 'tl', 'hash-2')]]),
  ...variants('updatePageContextualRetrievalState', [['default', (e) => e.updatePageContextualRetrievalState(SLUG, SRC, 'full', 'gen-1')]]),
  ...variants('listPages', [
    ['default', (e) => e.listPages()],
    ['type', (e) => e.listPages({ type: 'person' })],
    ['tag', (e) => e.listPages({ tag: 'founder' })],
    ['updated_after', (e) => e.listPages({ updated_after: '2026-01-01T00:00:00Z' })],
    ['updatedAfterKeyset', (e) => e.listPages({ updatedAfterKeyset: { updatedAt: '2026-01-01T00:00:00.000000Z', slug: SLUG } })],
    ['slugPrefix', (e) => e.listPages({ slugPrefix: 'people/' })],
    ['sourceId', (e) => e.listPages({ sourceId: SRC })],
    ['sourceIds', (e) => e.listPages({ sourceIds: SRCS })],
    ['includeDeleted', (e) => e.listPages({ includeDeleted: true })],
    ['excludePrivate', (e) => e.listPages({ excludePrivate: true })],
    ['effective_after', (e) => e.listPages({ effective_after: '2026-01-01' })],
    ['effective_before', (e) => e.listPages({ effective_before: '2026-01-01' })],
    ['sort', (e) => e.listPages({ sort: 'slug' })],
  ]),
  ...variants('listKnownNames', [
    ['person', (e) => e.listKnownNames({ sourceIds: SRCS, types: { types: ['person'], per_source: [] } })],
    ['remote', (e) => e.listKnownNames({ sourceIds: SRCS, types: { types: ['person', 'company'], per_source: [] }, policy: { excludePrivate: true } })],
  ]),
  ...variants('findPages', [
    ['name', (e) => e.findPages({ pattern: { kind: 'name', like: '%acme%', lead: '' }, limit: 50, excludeSlugPrefixes: [] })],
    ['glob+types+sourceIds+remote', (e) => e.findPages({ pattern: { kind: 'glob', like: 'people/%acme%', lead: 'people/' }, types: ['person'], limit: 10, sourceIds: SRCS, untrusted: { excludePrivate: true }, excludeSlugPrefixes: ['test/', '.raw/'] })],
  ]),
  ...variants('countPagesBy', [
    ['totals', (e) => e.countPagesBy({})],
    ['grouped+since+remote', (e) => e.countPagesBy({ sourceId: SRC, since: '2026-01-01', untrusted: { excludePrivate: true } }, (types: string[]) => types)],
  ]),
  ...variants('getAllSlugs', [
    ['default', (e) => e.getAllSlugs()],
    ['sourceId', (e) => e.getAllSlugs({ sourceId: SRC })],
  ]),
  ...variants('listAllPageRefs', [['default', (e) => e.listAllPageRefs()]]),
  ...variants('listEntityKeyRows', [
    ['default', (e) => e.listEntityKeyRows({ types: ['person', 'company'], keys: ['email'], limit: 10 })],
    ['after', (e) => e.listEntityKeyRows({ types: ['person'], keys: ['email', 'external_id'], after: { source_id: SRC, slug: 'people/alice-example' }, limit: 10 })],
  ]),
  ...variants('listPrefixSampledPages', [
    ['default', (e) => e.listPrefixSampledPages({ prefixes: ['people/alice-example'] })],
    ['sourceIds', (e) => e.listPrefixSampledPages({ prefixes: ['people/alice-example'], sourceIds: SRCS, staleBias: true })],
  ]),
  ...variants('listCorpusSample', [
    ['default', (e) => e.listCorpusSample({ n: 5 })],
    ['seed', (e) => e.listCorpusSample({ n: 5, seed: 0.5, sourceId: SRC })],
  ]),
  ...variants('resolveSlugs', [
    ['exactHit', (e) => e.resolveSlugs(SLUG), [[/^SELECT slug FROM pages WHERE slug = /, [{ slug: SLUG }]]]],
    ['fuzzy', (e) => e.resolveSlugs('alice')],
    ['sourceId', (e) => e.resolveSlugs('alice', { sourceId: SRC })],
    ['sourceIds', (e) => e.resolveSlugs('alice', { sourceIds: SRCS })],
    ['excludePrivate', (e) => e.resolveSlugs('alice', { excludePrivate: true })],
  ]),
  ...variants('findByTitleFuzzy', [
    ['default', (e) => e.findByTitleFuzzy('Alice Example')],
    ['sourceId', (e) => e.findByTitleFuzzy('Alice Example', 'people', 0.55, SRC)],
    ['lowSimilarity', (e) => e.findByTitleFuzzy('Alice Example', undefined, 0.2)],
  ]),
  ...variants('getPageTimestamps', [['default', (e) => e.getPageTimestamps([SLUG])]]),
  ...variants('createVersion', [
    ['default', (e) => e.createVersion(SLUG), [[/page_versions/, [{ id: 1, page_id: 1, compiled_truth: 'x', frontmatter: {}, snapshot_at: EPOCH }]], pageId]],
  ]),
  ...variants('getVersions', [
    ['default', (e) => e.getVersions(SLUG)],
    ['sourceId', (e) => e.getVersions(SLUG, { sourceId: SRC })],
    ['sourceIds', (e) => e.getVersions(SLUG, { sourceIds: SRCS })],
    ['excludePrivate', (e) => e.getVersions(SLUG, { excludePrivate: true })],
    ['limit', (e) => e.getVersions(SLUG, { sourceId: SRC, limit: 3 })],
    ['metadataOnly', (e) => e.getVersions(SLUG, { sourceIds: SRCS, includeBody: false })],
  ]),
  ...variants('revertToVersion', [
    ['default', (e) => e.revertToVersion(SLUG, 3)],
    ['sourceId', (e) => e.revertToVersion(SLUG, 3, { sourceId: SRC })],
  ]),
  ...variants('updateSlug', [
    ['moved', (e) => e.updateSlug(SLUG, 'people/alice-example-2', { sourceId: SRC }), [[/^UPDATE pages SET slug = \$1/, [{ id: 1 }]], [/page_versions/, [{ id: 1, page_id: 1, compiled_truth: 'x', frontmatter: {}, snapshot_at: EPOCH }]]]],
    ['noop', (e) => e.updateSlug(SLUG, 'people/alice-example-2'), [[/page_versions/, [{ id: 1, page_id: 1, compiled_truth: 'x', frontmatter: {}, snapshot_at: EPOCH }]]]],
  ]),
  ...variants('resolveSlugWithAlias', [['default', (e) => e.resolveSlugWithAlias('alice', SRC)]]),
  ...variants('resolveSlugWithAliasDetailed', [
    ['default', (e) => e.resolveSlugWithAliasDetailed('alice', SRCS)],
    ['excludePrivate', (e) => e.resolveSlugWithAliasDetailed('alice', SRC, { excludePrivate: true })],
  ]),
  ...variants('setPageAliases', [
    ['default', (e) => e.setPageAliases(SLUG, SRC, ['alice', 'alice example'])],
    ['empty', (e) => e.setPageAliases(SLUG, SRC, [])],
  ]),
  ...variants('countStalePagesForExtraction', [
    ['default', (e) => e.countStalePagesForExtraction()],
    ['versionTs+sourceId', (e) => e.countStalePagesForExtraction({ versionTs: '2026-01-01T00:00:00Z', sourceId: SRC })],
    ['attendance-exclude', (e) => e.countStalePagesForExtraction({ versionTs: '2026-01-01T00:00:00Z', attendance: 'exclude' })],
    ['attendance-blocked+sourceId', (e) => e.countStalePagesForExtraction({ versionTs: '2026-01-01T00:00:00Z', sourceId: SRC, attendance: 'blocked' })],
  ]),
  ...variants('listStalePagesForExtraction', [
    ['default', (e) => e.listStalePagesForExtraction({ batchSize: 10 })],
    ['afterPageId+versionTs+sourceId', (e) => e.listStalePagesForExtraction({ batchSize: 10, afterPageId: 4, versionTs: '2026-01-01T00:00:00Z', sourceId: SRC })],
  ]),
  ...variants('markPagesExtractedBatch', [['default', (e) => e.markPagesExtractedBatch([{ slug: SLUG, source_id: SRC }], '2026-01-01T00:00:00Z')]]),
  ...variants('markPagesAttendanceBlocked', [['default', (e) => e.markPagesAttendanceBlocked([{ slug: SLUG, source_id: SRC, revision: '00000000-0000-4000-8000-000000000001' }])]]),
  ...variants('countStaleFrontmatterKeyPages', [['default', (e) => e.countStaleFrontmatterKeyPages({ sourceIds: [SRC] })]]),
  ...variants('listStaleFrontmatterKeyPages', [['default', (e) => e.listStaleFrontmatterKeyPages({ sourceId: SRC, afterId: 0, limit: 10 })]]),
  ...variants('stripStaleFrontmatterKeys', [['default', (e) => e.stripStaleFrontmatterKeys({ sourceId: SRC, ids: [1] })]]),

  // ── links ──
  ...variants('addLink', [
    ['default', (e) => e.addLink(SLUG, SLUG2, 'works at', 'works_at'), [[/WITH endpoint_state/, [{ from_exists: true, to_exists: true }]]]],
  ]),
  ...variants('addLinksBatch', [['default', (e) => e.addLinksBatch([{ from_slug: SLUG, to_slug: SLUG2, link_type: 'works_at' }])]]),
  ...variants('replaceDerivedLinks', [
    ['default', (e) => e.replaceDerivedLinks({ slug: SLUG, sourceId: SRC, expectedRevision: REVISION, sourceIncarnation: INCARNATION }, [{ from_slug: SLUG, to_slug: SLUG2, link_type: 'works_at' }]), [[/INSERT INTO links \(from_page_id, to_page_id, link_type, context, link_source, link_kind/, [{ one: 1 }]]]],
  ]),
  ...variants('replaceDerivedLinksBatch', [
    ['default', (e) => e.replaceDerivedLinksBatch([{ origin: { slug: SLUG, sourceId: SRC, expectedRevision: REVISION, sourceIncarnation: INCARNATION }, links: [{ from_slug: SLUG, to_slug: SLUG2, link_type: 'works_at' }] }]), [
      [/AS batch_prior_bytes/, [{ ...PAGE_ROW, batch_n: 1, batch_slug: SLUG, batch_source_id: SRC, source_incarnation: INCARNATION, snapshot_tags: [], snapshot_withdrawals: [], fingerprint_body: null, fingerprint_timeline: null }]],
      [/INSERT INTO links \(from_page_id, to_page_id, link_type, context, link_source, link_kind/, [{ one: 1 }]]]],
  ]),
  ...variants('removeLinksByPagesAndSource', [
    ['default', (e) => e.removeLinksByPagesAndSource([{ slug: SLUG, source_id: SRC }], { linkSource: 'markdown' })],
  ]),
  ...variants('removeLink', [
    ['default', (e) => e.removeLink(SLUG, SLUG2)],
    ['linkType', (e) => e.removeLink(SLUG, SLUG2, 'works_at')],
    ['linkSource', (e) => e.removeLink(SLUG, SLUG2, undefined, 'markdown')],
    ['linkType+linkSource', (e) => e.removeLink(SLUG, SLUG2, 'works_at', 'markdown')],
  ]),
  ...variants('getLinks', [
    ['default', (e) => e.getLinks(SLUG)],
    ['sourceId', (e) => e.getLinks(SLUG, { sourceId: SRC })],
    ['sourceIds', (e) => e.getLinks(SLUG, { sourceIds: SRCS })],
    ['excludePrivate', (e) => e.getLinks(SLUG, { excludePrivate: true })],
  ]),
  ...variants('getBacklinks', [
    ['default', (e) => e.getBacklinks(SLUG)],
    ['sourceId', (e) => e.getBacklinks(SLUG, { sourceId: SRC })],
    ['sourceIds', (e) => e.getBacklinks(SLUG, { sourceIds: SRCS })],
    ['excludePrivate', (e) => e.getBacklinks(SLUG, { excludePrivate: true })],
  ]),
  ...variants('listLinkSources', [
    ['default', (e) => e.listLinkSources()],
    ['sourceId', (e) => e.listLinkSources({ sourceId: SRC })],
    ['sourceIds', (e) => e.listLinkSources({ sourceIds: SRCS })],
  ]),
  ...variants('traverseGraph', [
    ['default', (e) => e.traverseGraph(SLUG, 2)],
    ['sourceId', (e) => e.traverseGraph(SLUG, 2, { sourceId: SRC })],
    ['sourceIds', (e) => e.traverseGraph(SLUG, 2, { sourceIds: SRCS })],
    ['frontierCap', (e) => e.traverseGraph(SLUG, 2, { frontierCap: 50 })],
    ['excludePrivate', (e) => e.traverseGraph(SLUG, 2, { excludePrivate: true })],
  ]),
  ...variants('traversePaths', [['default', (e) => e.traversePaths(SLUG)]]),
  ...variants('traversePathsDetailed', [
    ['default', (e) => e.traversePathsDetailed(SLUG)],
    ['in', (e) => e.traversePathsDetailed(SLUG, { direction: 'in' })],
    ['both', (e) => e.traversePathsDetailed(SLUG, { direction: 'both' })],
    ['out+sourceId+linkType', (e) => e.traversePathsDetailed(SLUG, { sourceId: SRC, linkType: 'works_at' })],
    ['both+sourceIds+excludePrivate', (e) => e.traversePathsDetailed(SLUG, { direction: 'both', sourceIds: SRCS, excludePrivate: true })],
  ]),
  ...variants('findOrphanPages', [
    ['default', (e) => e.findOrphanPages()],
    ['inbound', (e) => e.findOrphanPages({ mode: 'inbound' })],
    ['sourceId', (e) => e.findOrphanPages({ sourceId: SRC })],
    ['sourceIds+excludePrivate', (e) => e.findOrphanPages({ sourceIds: SRCS, excludePrivate: true })],
  ]),

  // ── tags ──
  ...variants('addTag', [
    ['default', (e) => e.addTag(SLUG, 'founder'), [pageId]],
    ['frontmatter', (e) => e.addTag(SLUG, 'founder', { sourceId: SRC, tagSource: 'frontmatter' }), [pageId]],
  ]),
  ...variants('removeTag', [['default', (e) => e.removeTag(SLUG, 'founder')]]),
  ...variants('getTags', [
    ['default', (e) => e.getTags(SLUG)],
    ['sourceIds', (e) => e.getTags(SLUG, { sourceIds: SRCS })],
    ['excludePrivate+liveOnly', (e) => e.getTags(SLUG, { excludePrivate: true, liveOnly: true })],
  ]),

  // ── timeline ──
  ...variants('addTimelineEntry', [
    ['default', (e) => e.addTimelineEntry(SLUG, { date: '2026-01-02', summary: 'Met Acme Example' }), [[/WITH page_state/, [{ page_exists: true, inserted: true }]]]],
  ]),
  ...variants('addTimelineEntriesBatch', [['default', (e) => e.addTimelineEntriesBatch([{ slug: SLUG, date: '2026-01-02', summary: 'Met Acme Example' }])]]),
  ...variants('getTimeline', [
    ['default', (e) => e.getTimeline(SLUG)],
    ['sourceId', (e) => e.getTimeline(SLUG, { sourceId: SRC })],
    ['sourceIds+after+before', (e) => e.getTimeline(SLUG, { sourceIds: SRCS, after: '2026-01-01', before: '2026-02-01' })],
    ['excludePrivate', (e) => e.getTimeline(SLUG, { excludePrivate: true })],
  ]),
  ...variants('getTimelineForDate', [
    ['default', (e) => e.getTimelineForDate('2026-01-02')],
    ['week+sourceId', (e) => e.getTimelineForDate('2026-01-02', { week: true, sourceId: SRC })],
    ['sourceIds+excludePrivate', (e) => e.getTimelineForDate('2026-01-02', { sourceIds: SRCS, excludePrivate: true })],
    ['excludePrivate', (e) => e.getTimelineForDate('2026-01-02', { excludePrivate: true })],
  ]),
  ...variants('getSince', [
    ['default', (e) => e.getSince('2026-01-02')],
    ['kind+sourceId', (e) => e.getSince('2026-01-02', { kind: 'meeting', sourceId: SRC })],
  ]),
  ...variants('getOnThisDay', [
    ['default', (e) => e.getOnThisDay()],
    ['date+sourceIds', (e) => e.getOnThisDay({ date: '2026-01-02', sourceIds: SRCS })],
  ]),
  ...variants('getLastSeen', [
    ['default', (e) => e.getLastSeen(SLUG)],
    ['asof+sourceId', (e) => e.getLastSeen(SLUG, { asof: '2026-01-02', sourceId: SRC })],
  ]),
  ...variants('upsertEventProjection', [
    ['default', (e) => e.upsertEventProjection({ depthSlug: SLUG, eventSlug: 'events/acme-example-offsite', date: '2026-01-02', summary: 'Offsite' })],
  ]),

  // ── sources ──
  ...variants('listAllSources', [['default', (e) => e.listAllSources()]]),
  ...variants('listSourceLocalPaths', [['default', (e) => e.listSourceLocalPaths()]]),
  ...variants('updateSourceConfig', [['default', (e) => e.updateSourceConfig(SRC, { federated: true })]]),
  ...variants('getSource', [['default', (e) => e.getSource(SRC)]]),
  ...variants('listLocalPathSources', [['default', (e) => e.listLocalPathSources()]]),
  ...variants('listSourceRoutingRows', [['default', (e) => e.listSourceRoutingRows()]]),
  ...variants('countDefaultSourceSplit', [['default', (e) => e.countDefaultSourceSplit()]]),
  ...variants('listImportOriginDirs', [['default', (e) => e.listImportOriginDirs(SRC)]]),
  ...variants('sampleImportedDirSlugs', [['default', (e) => e.sampleImportedDirSlugs(SRC, ['file:///notes'])]]),
  ...variants('sampleDefaultHashTwinSlugs', [['default', (e) => e.sampleDefaultHashTwinSlugs(SRC)]]),
  ...variants('listActiveSourceConfigs', [['default', (e) => e.listActiveSourceConfigs()]]),
  ...variants('markSourceSynced', [['default', (e) => e.markSourceSynced(SRC)]]),

  // ── files ──
  ...variants('upsertFile', [
    ['default', (e) => e.upsertFile({ filename: 'a.png', storage_path: 'attachments/a.png', content_hash: 'h' }), [[/INSERT INTO files/, [{ id: 1, created: true }]]]],
  ]),
  ...variants('getFile', [['default', (e) => e.getFile(SRC, 'attachments/a.png')]]),
  ...variants('listFilesForPage', [['default', (e) => e.listFilesForPage(1)]]),
  ...variants('listFiles', [['default', (e) => e.listFiles({ limit: 100 })], ['page_slug', (e) => e.listFiles({ pageSlug: 'people/alice-example', limit: 100 })]]),

  // ── chunks ──
  ...variants('upsertChunks', [
    ['default', (e) => e.upsertChunks(SLUG, [{ chunk_index: 0, chunk_text: 'Alice Example body.', chunk_source: 'compiled_truth' }]), [pageId]],
    ['embedding', (e) => e.upsertChunks(SLUG, [{ chunk_index: 0, chunk_text: 'Alice Example body.', chunk_source: 'compiled_truth', embedding: EMB, model: 'test-model', embedding_input_hash: 'ih' }], { sourceId: SRC }), [pageId]],
    ['empty', (e) => e.upsertChunks(SLUG, []), [pageId]],
    ['expectedRevision', (e) => e.upsertChunks(SLUG, [{ chunk_index: 0, chunk_text: 'x', chunk_source: 'compiled_truth' }], { sourceId: SRC, expectedRevision: REVISION }), [pageId]],
    ['embeddingColumn', (e) => e.upsertChunks(SLUG, [{ chunk_index: 0, chunk_text: 'x', chunk_source: 'compiled_truth', embedding: EMB }], { embeddingColumn: { name: 'embedding_voyage', dimensions: 3, embeddingModel: 'voyage-test', vectorType: 'halfvec' } }), [pageId]],
  ]),
  ...variants('sealChunks', [
    ['default', (e) => e.sealChunks(SLUG, [{ chunk_index: 0, chunk_text: 'Alice Example body.', chunk_source: 'compiled_truth' }]), [pageId, sealedPage]],
    ['expectedRevision', (e) => e.sealChunks(SLUG, [], { sourceId: SRC, expectedRevision: REVISION }), [pageId, sealedPage]],
  ]),
  ...variants('getChunks', [
    ['default', (e) => e.getChunks(SLUG)],
    ['sourceIds', (e) => e.getChunks(SLUG, { sourceIds: SRCS })],
    ['includeEmbedding', (e) => e.getChunks(SLUG, { includeEmbedding: true })],
    ['excludePrivate', (e) => e.getChunks(SLUG, { excludePrivate: true })],
    ['includeUnsealed', (e) => e.getChunks(SLUG, { includeUnsealed: true })],
    ['requireSafeChunks', (e) => e.getChunks(SLUG, { requireSafeChunks: true })],
  ]),
  ...variants('getChunkPage', [
    ['default', (e) => e.getChunkPage(SLUG, { fromIndex: 50, limit: 50 })],
    ['sourceIds+excludePrivate', (e) => e.getChunkPage(SLUG, { sourceIds: SRCS, excludePrivate: true, fromIndex: 0, limit: 10 })],
  ]),
  ...variants('countStaleChunks', [
    ['default', (e) => e.countStaleChunks()],
    ['signature+sourceId', (e) => e.countStaleChunks({ signature: 'model:3', sourceId: SRC })],
    ['signature+includeNullSignature', (e) => e.countStaleChunks({ signature: 'model:3', includeNullSignature: true })],
  ]),
  ...variants('sumStaleChunkChars', [
    ['default', (e) => e.sumStaleChunkChars()],
    ['signature', (e) => e.sumStaleChunkChars({ signature: 'model:3' })],
  ]),
  ...variants('setPageEmbeddingSignature', [['default', (e) => e.setPageEmbeddingSignature(SLUG, { signature: 'model:3' })]]),
  ...variants('invalidateStaleSignatureEmbeddings', [
    ['default', (e) => e.invalidateStaleSignatureEmbeddings({ signature: 'model:3' })],
    ['sourceId+includeNullSignature', (e) => e.invalidateStaleSignatureEmbeddings({ signature: 'model:3', sourceId: SRC, includeNullSignature: true })],
  ]),
  ...variants('invalidateContentDriftEmbeddings', [
    ['default', (e) => e.invalidateContentDriftEmbeddings()],
    ['sourceId', (e) => e.invalidateContentDriftEmbeddings({ sourceId: SRC })],
  ]),
  ...variants('listStaleChunks', [
    ['default', (e) => e.listStaleChunks()],
    ['sourceId', (e) => e.listStaleChunks({ sourceId: SRC })],
    ['updated_desc', (e) => e.listStaleChunks({ orderBy: 'updated_desc' })],
    ['updated_desc+cursor', (e) => e.listStaleChunks({ orderBy: 'updated_desc', afterUpdatedAt: '2026-01-01T00:00:00Z', afterPageId: 3, afterChunkIndex: 1 })],
    ['updated_desc+sourceId', (e) => e.listStaleChunks({ orderBy: 'updated_desc', sourceId: SRC })],
    ['updated_desc+sourceId+cursor', (e) => e.listStaleChunks({ orderBy: 'updated_desc', sourceId: SRC, afterUpdatedAt: '2026-01-01T00:00:00Z', afterPageId: 3 })],
  ]),
  ...variants('countChunklessPagesWithContent', [
    ['default', (e) => e.countChunklessPagesWithContent()],
    ['sourceId', (e) => e.countChunklessPagesWithContent({ sourceId: SRC })],
  ]),
  ...variants('listChunklessPagesWithContent', [
    ['default', (e) => e.listChunklessPagesWithContent()],
    ['afterPageId+sourceId', (e) => e.listChunklessPagesWithContent({ afterPageId: 3, sourceId: SRC, batchSize: 5 })],
  ]),
  ...variants('readEmbeddingStateCounts', [
    ['full', (e) => e.readEmbeddingStateCounts({ mode: 'full', purgeWindowHours: 72 })],
    ['full+sourceIds', (e) => e.readEmbeddingStateCounts({ mode: 'full', sourceIds: [SRC], purgeWindowHours: 72 })],
    ['ops', (e) => e.readEmbeddingStateCounts({ mode: 'ops', purgeWindowHours: 72 })],
  ]),
  ...variants('listEmbeddingStateRows', [
    ['default', (e) => e.listEmbeddingStateRows({ states: ['pending', 'empty'], limit: 51, purgeWindowHours: 72 })],
    ['sourceIds', (e) => e.listEmbeddingStateRows({ sourceIds: [SRC], states: ['keyword_only'], limit: 11, purgeWindowHours: 72 })],
  ]),
  ...variants('deleteChunks', [['default', (e) => e.deleteChunks(SLUG)]]),
  ...variants('getEmbeddingsByChunkIds', [
    ['default', (e) => e.getEmbeddingsByChunkIds([1, 2])],
    ['column', (e) => e.getEmbeddingsByChunkIds([1, 2], 'embedding_voyage')],
  ]),
  ...variants('getChunkWindows', [
    ['default', (e) => e.getChunkWindows([{ page_id: 1, from_index: 0, to_index: 4, priority: 0 }], { chunkSources: ['compiled_truth', 'timeline'], maxRows: 16 })],
    ['scopedPrivateSafe', (e) => e.getChunkWindows([{ page_id: 1, from_index: 0, to_index: 4, priority: 0 }], { sourceIds: SRCS, excludePrivate: true, requireSafeChunks: true, chunkSources: ['compiled_truth'], maxRows: 16 })],
  ]),
  ...variants('getChunksWithEmbeddings', [
    ['default', (e) => e.getChunksWithEmbeddings(SLUG)],
    ['sourceId+includeUnsealed', (e) => e.getChunksWithEmbeddings(SLUG, { sourceId: SRC, includeUnsealed: true })],
  ]),

  // ── facts ──
  ...variants('insertFact', [
    ['default', (e) => e.insertFact({ fact: 'Alice Example founded Acme Example', entity_slug: SLUG, source: 'cli:test' }, { source_id: SRC }), [[/INSERT INTO facts/, [{ id: 7, status: 'inserted' }]]]],
    ['noEntity', (e) => e.insertFact({ fact: 'A standalone fact', source: 'cli:test' }, { source_id: SRC }), [[/INSERT INTO facts/, [{ id: 7 }]]]],
    ['supersedeId+embedding', (e) => e.insertFact({ fact: 'Alice Example founded Acme Example', entity_slug: SLUG, source: 'cli:test', embedding: EMB, embedding_model: 'test-model' }, { source_id: SRC, supersedeId: 3 }), [[/INSERT INTO facts/, [{ id: 7 }]]]],
  ]),
  ...variants('expireFact', [
    ['default', (e) => e.expireFact(7)],
    ['supersededBy', (e) => e.expireFact(7, { supersededBy: 8, at: EPOCH })],
  ]),
  ...variants('insertFacts', [
    ['default', (e) => e.insertFacts([{ fact: 'f1', source: 'cli:test', entity_slug: SLUG, row_num: 1, source_markdown_slug: SLUG }], { source_id: SRC }), [[/INSERT INTO facts/, [{ id: 7 }]]]],
    ['deleteForPageFirst', (e) => e.insertFacts([{ fact: 'f1', source: 'cli:test', entity_slug: SLUG, row_num: 1, source_markdown_slug: SLUG, superseded_by_row: 2 }, { fact: 'f2', source: 'cli:test', entity_slug: SLUG, row_num: 2, source_markdown_slug: SLUG, embedding: EMB, embedding_model: 'test-model' }], { source_id: SRC }, { deleteForPageFirst: { slug: SLUG, excludeSourcePrefixes: ['cli:'], preserveExpiredLegacy: true } }), [[/INSERT INTO facts/, [{ id: 7 }]]]],
  ]),
  ...variants('deleteFactsForPage', [
    ['default', (e) => e.deleteFactsForPage(SLUG, SRC)],
    ['excludeSourcePrefixes+preserveExpiredLegacy', (e) => e.deleteFactsForPage(SLUG, SRC, { excludeSourcePrefixes: ['cli:'], preserveExpiredLegacy: true })],
  ]),
  ...variants('listFactsByEntity', [
    ['default', (e) => e.listFactsByEntity(SRC, SLUG)],
    ['allFilters', (e) => e.listFactsByEntity(SRC, SLUG, { activeOnly: false, unconsolidatedOnly: true, kinds: ['fact'], visibility: ['world'], excludeAuditRows: true, grep: 'acme' })],
  ]),
  ...variants('listFactsKeyset', [
    ['default', (e) => e.listFactsKeyset(SRC, null)],
    ['strictTime', (e) => e.listFactsKeyset(SRC, { createdAt: '2026-08-10T12:00:00.000100Z', id: null }, { visibility: ['world'] })],
    ['keyset', (e) => e.listFactsKeyset(SRC, { createdAt: '2026-08-10T12:00:00.000100Z', id: 7 }, { activeOnly: false, fingerprint: true, limit: 51 })],
  ]),
  ...variants('listFactsSince', [
    ['default', (e) => e.listFactsSince(SRC, EPOCH)],
    ['allFilters', (e) => e.listFactsSince(SRC, EPOCH, { entitySlug: SLUG, sessionId: 's1', eventTime: true, activeOnly: false, unconsolidatedOnly: true, kinds: ['fact'], visibility: ['world'], excludeAuditRows: true, grep: 'acme' })],
  ]),
  ...variants('listFactsBySession', [
    ['default', (e) => e.listFactsBySession(SRC, 's1')],
    ['allFilters', (e) => e.listFactsBySession(SRC, 's1', { activeOnly: false, unconsolidatedOnly: true, kinds: ['fact'], visibility: ['world'], excludeAuditRows: true, grep: 'acme' })],
  ]),
  ...variants('listSupersessions', [
    ['default', (e) => e.listSupersessions(SRC)],
    ['since+visibility', (e) => e.listSupersessions(SRC, { since: EPOCH, visibility: ['world'] })],
  ]),
  ...variants('countUnconsolidatedFacts', [['default', (e) => e.countUnconsolidatedFacts(SRC)]]),
  ...variants('findCandidateDuplicates', [
    ['default', (e) => e.findCandidateDuplicates(SRC, SLUG, 'Alice Example founded Acme Example')],
    ['embedding', (e) => e.findCandidateDuplicates(SRC, SLUG, 'Alice Example founded Acme Example', { embedding: EMB, embeddingModel: 'test-model' })],
  ]),
  ...variants('consolidateFact', [['default', (e) => e.consolidateFact(7, 9)]]),
  ...variants('findTrajectory', [
    ['default', (e) => e.findTrajectory({ entitySlug: SLUG })],
    ['sourceIds+metric+since+until', (e) => e.findTrajectory({ entitySlug: SLUG, sourceIds: SRCS, metric: 'mrr', kind: 'metric', since: '2026-01-01', until: '2026-06-01', remote: false })],
    ['event', (e) => e.findTrajectory({ entitySlug: SLUG, kind: 'event' })],
  ]),
  ...variants('getFactsHealth', [['default', (e) => e.getFactsHealth(SRC)]]),
  ...variants('migrateFactsToCanonical', [['default', (e) => e.migrateFactsToCanonical('people/alice', SLUG, SRC)]]),
  ...variants('mergeOntologyFact', [
    ['insert', (e) => e.mergeOntologyFact({ entitySlug: SLUG, dimension: 'role', value: 'founder', source: SLUG }), [[/INSERT INTO facts/, [{ id: 7 }]]]],
    ['corroborate', (e) => e.mergeOntologyFact({ entitySlug: SLUG, dimension: 'role', value: 'founder', source: SLUG }), [[/SELECT id, value_hash, valid_from FROM facts/, [{ id: 3, value_hash: valueHash('founder'), valid_from: null }]], [/INSERT INTO facts/, [{ id: 7 }]]]],
    ['supersede', (e) => e.mergeOntologyFact({ entitySlug: SLUG, dimension: 'role', value: 'ceo', source: SLUG }), [[/SELECT id, value_hash, valid_from FROM facts/, [{ id: 3, value_hash: 'other', valid_from: null }]], [/INSERT INTO facts/, [{ id: 7 }]]]],
  ]),
  ...variants('getOntology', [
    ['default', (e) => e.getOntology(SLUG)],
    ['sourceIds+excludePrivate', (e) => e.getOntology(SLUG, { sourceIds: SRCS, excludePrivate: true, asof: '2026-01-01' })],
  ]),
  ...variants('discoverOntologyDimensions', [
    ['default', (e) => e.discoverOntologyDimensions()],
    ['sourceIds', (e) => e.discoverOntologyDimensions({ sourceIds: SRCS })],
  ]),
  ...variants('findOntologyConflicts', [
    ['default', (e) => e.findOntologyConflicts()],
    ['sourceIds+excludePrivate', (e) => e.findOntologyConflicts({ sourceIds: SRCS, excludePrivate: true })],
  ]),

  // ── takes ──
  ...variants('addTakesBatch', [['default', (e) => e.addTakesBatch([{ page_id: 1, row_num: 1, claim: 'Acme Example will grow', kind: 'bet', holder: 'alice-example', weight: 0.7 }])]]),
  ...variants('listActiveTakesForPages', [
    ['default', (e) => e.listActiveTakesForPages([1, 2])],
    ['allowList', (e) => e.listActiveTakesForPages([1], { takesHoldersAllowList: ['alice-example'] })],
  ]),
  ...variants('writeContradictionsRun', [
    ['default', (e) => e.writeContradictionsRun({ run_id: 'r1', judge_model: 'm', prompt_version: 'v1', queries_evaluated: 1, queries_with_contradiction: 0, total_contradictions_flagged: 0, wilson_ci_lower: 0, wilson_ci_upper: 1, judge_errors_total: 0, cost_usd_total: 0, duration_ms: 1, source_tier_breakdown: {}, report_json: {} })],
  ]),
  ...variants('loadContradictionsTrend', [['default', (e) => e.loadContradictionsTrend(30)]]),
  ...variants('getContradictionCacheEntry', [['default', (e) => e.getContradictionCacheEntry({ chunk_a_hash: 'a', chunk_b_hash: 'b', model_id: 'm', prompt_version: 'v1', truncation_policy: 't' })]]),
  ...variants('putContradictionCacheEntry', [['default', (e) => e.putContradictionCacheEntry({ chunk_a_hash: 'a', chunk_b_hash: 'b', model_id: 'm', prompt_version: 'v1', truncation_policy: 't', verdict: { contradicts: false } })]]),
  ...variants('sweepContradictionCache', [['default', (e) => e.sweepContradictionCache()]]),
  ...variants('listTakes', [
    ['default', (e) => e.listTakes()],
    ['sourceId', (e) => e.listTakes({ sourceId: SRC })],
    ['sourceIds+excludePrivate', (e) => e.listTakes({ sourceIds: SRCS, excludePrivate: true, holder: 'alice-example', resolved: false, sortBy: 'weight' })],
  ]),
  ...variants('searchTakes', [
    ['default', (e) => e.searchTakes('acme')],
    ['sourceId', (e) => e.searchTakes('acme', { sourceId: SRC })],
    ['sourceIds+excludePrivate', (e) => e.searchTakes('acme', { sourceIds: SRCS, excludePrivate: true, takesHoldersAllowList: ['alice-example'] })],
  ]),
  ...variants('searchTakesVector', [
    ['default', (e) => e.searchTakesVector(EMB)],
    ['sourceId', (e) => e.searchTakesVector(EMB, { sourceId: SRC })],
    ['sourceIds+excludePrivate', (e) => e.searchTakesVector(EMB, { sourceIds: SRCS, excludePrivate: true })],
  ]),
  ...variants('getTakeEmbeddings', [['default', (e) => e.getTakeEmbeddings([1, 2])]]),
  ...variants('countStaleTakes', [['default', (e) => e.countStaleTakes()]]),
  ...variants('listStaleTakes', [['default', (e) => e.listStaleTakes()]]),
  ...variants('updateTakeEmbeddings', [['default', (e) => e.updateTakeEmbeddings([{ take_id: 1, embedding: EMB, claim: 'x', model: 'openai:text-embedding-3-large' }])]]),
  ...variants('updateTake', [
    ['default', (e) => e.updateTake(1, 1, { since_date: '2026-01-01' }), [[/UPDATE takes/, [{ id: 1 }]]]],
    ['weight', (e) => e.updateTake(1, 1, { weight: 0.8 }), [[/UPDATE takes/, [{ id: 1 }]]]],
  ]),
  ...variants('supersedeTake', [
    ['default', (e) => e.supersedeTake(1, 1, { claim: 'Acme Example will grow fast', kind: 'bet', holder: 'alice-example' }), [[/FROM takes/, [{ page_id: 1, row_num: 1, resolved_at: null, max_row: 1, next_row: 2 }]]]],
  ]),
  ...variants('resolveTake', [
    ['default', (e) => e.resolveTake(1, 1, { quality: 'correct', resolvedBy: 'alice-example' }), [[/FROM takes/, [{ page_id: 1, row_num: 1, resolved_at: null, kind: 'bet' }]]]],
  ]),
  ...variants('getScorecard', [
    ['default', (e) => e.getScorecard({}, undefined), [[/AS total_bets/, [{ total_bets: 0, resolved: 0, correct: 0, incorrect: 0, partial: 0, unresolvable_count: 0, brier: null }]]]],
    ['allFilters', (e) => e.getScorecard({ holder: 'alice-example', domainPrefix: 'companies/', since: '2026-01-01', until: '2026-06-01', sourceIds: SRCS, excludePrivate: true }, ['alice-example']), [[/AS total_bets/, [{ total_bets: 0, resolved: 0, correct: 0, incorrect: 0, partial: 0, unresolvable_count: 0, brier: null }]]]],
    ['sourceId', (e) => e.getScorecard({ sourceId: SRC }, undefined), [[/AS total_bets/, [{ total_bets: 0, resolved: 0, correct: 0, incorrect: 0, partial: 0, unresolvable_count: 0, brier: null }]]]],
  ]),
  ...variants('getCalibrationCurve', [
    ['default', (e) => e.getCalibrationCurve({}, undefined)],
    ['allFilters', (e) => e.getCalibrationCurve({ holder: 'alice-example', bucketSize: 0.2, sourceIds: SRCS, excludePrivate: true }, ['alice-example'])],
    ['sourceId', (e) => e.getCalibrationCurve({ sourceId: SRC }, undefined)],
  ]),
  ...variants('addSynthesisEvidence', [['default', (e) => e.addSynthesisEvidence([{ synthesis_page_id: 1, take_page_id: 2, take_row_num: 1, citation_index: 0 }])]]),

  // ── salience ──
  ...variants('batchLoadEmotionalInputs', [
    ['default', (e) => e.batchLoadEmotionalInputs()],
    ['slugs', (e) => e.batchLoadEmotionalInputs([SLUG])],
  ]),
  ...variants('setEmotionalWeightBatch', [
    ['default', (e) => e.setEmotionalWeightBatch([{ slug: SLUG, source_id: SRC, weight: 0.4 }])],
    ['empty', (e) => e.setEmotionalWeightBatch([])],
  ]),
  ...variants('getRecentSalience', [
    ['default', (e) => e.getRecentSalience({})],
    ['slugPrefix+sourceId+recency', (e) => e.getRecentSalience({ slugPrefix: 'people/', sourceId: SRC, recency_bias: 'on', takesHoldersAllowList: ['alice-example'], excludePrivate: true })],
    ['sourceIds', (e) => e.getRecentSalience({ sourceIds: SRCS })],
  ]),
  ...variants('listEnrichCandidates', [
    ['default', (e) => e.listEnrichCandidates({ types: ['person'], thinThreshold: 200, order: 'inbound-links' })],
    ['sourceIds+reenrich', (e) => e.listEnrichCandidates({ types: ['person'], thinThreshold: 200, order: 'inbound-links', sourceIds: SRCS, reenrichAfterMs: 86400000 })],
    ['sourceId', (e) => e.listEnrichCandidates({ types: ['person'], thinThreshold: 200, order: 'inbound-links', sourceId: SRC })],
    ['owner-contact', (e) => e.listEnrichCandidates({ types: ['person'], thinThreshold: 200, order: 'owner-contact', sourceId: SRC, ownerSlug: 'memory/owner', ownerSourceId: SRC })],
    ['owner-contact-no-owner', (e) => e.listEnrichCandidates({ types: ['person'], thinThreshold: 200, order: 'owner-contact', sourceIds: SRCS, reenrichAfterMs: 86400000 })],
  ]),
  ...variants('findAnomalies', [
    ['default', (e) => e.findAnomalies({ since: '2026-01-02' })],
    ['sourceId', (e) => e.findAnomalies({ since: '2026-01-02', sourceId: SRC, excludePrivate: true })],
    ['sourceIds', (e) => e.findAnomalies({ since: '2026-01-02', sourceIds: SRCS })],
  ]),

  // ── code-edges ──
  ...variants('addCodeEdges', [
    ['resolved+unresolved', (e) => e.addCodeEdges([
      { from_chunk_id: 1, to_chunk_id: 2, from_symbol_qualified: 'A.f', to_symbol_qualified: 'B.g', edge_type: 'calls' },
      { from_chunk_id: 1, from_symbol_qualified: 'A.f', to_symbol_qualified: 'C.h', edge_type: 'calls', source_id: SRC },
    ])],
  ]),
  ...variants('deleteCodeEdgesForChunks', [['default', (e) => e.deleteCodeEdgesForChunks([1, 2])]]),
  ...variants('getCallersOf', [
    ['default', (e) => e.getCallersOf('B.g')],
    ['sourceId', (e) => e.getCallersOf('B.g', { sourceId: SRC })],
    ['chunkId', (e) => e.getCallersOf('B.g', { sourceId: SRC, chunkId: 2 })],
  ]),
  ...variants('getCalleesOf', [
    ['default', (e) => e.getCalleesOf('A.f')],
    ['sourceId', (e) => e.getCalleesOf('A.f', { sourceId: SRC })],
    ['bareFallback', (e) => e.getCalleesOf('f', { bareFallback: true })],
    ['chunkId', (e) => e.getCalleesOf('A.f', { sourceId: SRC, chunkId: 1 })],
  ]),
  ...variants('getEdgesByChunk', [
    ['default', (e) => e.getEdgesByChunk(1)],
    ['in+edgeType', (e) => e.getEdgesByChunk(1, { direction: 'in', edgeType: 'calls' })],
    ['out', (e) => e.getEdgesByChunk(1, { direction: 'out' })],
  ]),
  ...variants('getCodeTraversalCache', [
    ['default', (e) => e.getCodeTraversalCache({ symbol_qualified: 'A.f', depth: 2, source_id: SRC, cluster_generation: 3 })],
  ]),
  ...variants('putCodeTraversalCache', [
    ['default', (e) => e.putCodeTraversalCache(
      { symbol_qualified: 'A.f', depth: 2, source_id: SRC, cluster_generation: 3 }, { nodes: ['A.f'] }, '2026-01-02T00:00:00.000Z', 7,
    )],
  ]),
  ...variants('clearCodeTraversalCache', [
    ['sourceId', (e) => e.clearCodeTraversalCache({ sourceId: SRC })],
    ['allSources', (e) => e.clearCodeTraversalCache({ allSources: true })],
  ]),

  // ── cjk-search (CJK branch only) ──
  ...variants('searchKeyword', [
    ['cjk', (e) => e.searchKeyword('東京 会議')],
    ['cjk+sourceIds+detailLow', (e) => e.searchKeyword('東京 会議', { sourceIds: SRCS, detail: 'low', type: 'person' })],
  ]),
  ...variants('searchKeywordChunks', [
    ['cjk', (e) => e.searchKeywordChunks('東京 会議')],
    ['cjk+sourceId', (e) => e.searchKeywordChunks('東京 会議', { sourceId: SRC })],
  ]),
];

/**
 * Read-path cases outside the 12 W1 domains. Not part of the SQL-text golden;
 * the RLS scope inventory (EO4) observes them so every Postgres read method's
 * scoping is pinned, including the search paths that open transactions.
 */
export const EXTRA_READ_CASES: SqlCase[] = [
  ...variants('searchKeyword', [
    ['fts', (e) => e.searchKeyword('alice example')],
    ['fts+sourceIds', (e) => e.searchKeyword('alice example', { sourceIds: SRCS })],
    ['fts+orFallback', (e) => e.searchKeyword('alice example', { orFallback: true })],
  ]),
  ...variants('searchKeywordChunks', [['fts', (e) => e.searchKeywordChunks('alice example')]]),
  ...variants('searchTitles', [['default', (e) => e.searchTitles('alice example', { sourceId: SRC })]]),
  ...variants('searchVector', [['default', (e) => e.searchVector(EMB, { sourceId: SRC }), [[/AS eligible/, [{ eligible: 0 }]]]]]),
  ...variants('getStats', [['default', (e) => e.getStats(), [[/as page_count/, [{ page_count: 0, chunk_count: 0, embedded_count: 0, link_count: 0, tag_count: 0, timeline_entry_count: 0 }]]]]]),
  ...variants('getHealth', [['default', (e) => e.getHealth(), [[/chunk_totals AS/, [{ page_count: 0, embed_coverage: 1, dead_links: 0, missing_embeddings: 0, link_count: 0, entity_page_count: 0, link_coverage: 0, timeline_coverage: 0 }]]]]]),
  ...variants('getRawData', [['default', (e) => e.getRawData(SLUG)]]),
  ...variants('getIngestLog', [['default', (e) => e.getIngestLog()]]),
  ...variants('getConfig', [['default', (e) => e.getConfig('embedding_model')]]),
  ...variants('getConfigValues', [['default', (e) => e.getConfigValues(['embedding_model', 'auto_link'])]]),
  ...variants('readManagedModeRows', [['default', (e) => e.readManagedModeRows()]]),
  ...variants('getSourceStrictness', [['default', (e) => e.getSourceStrictness(SRC)]]),
  ...variants('readPersistenceBrainId', [['default', (e) => e.readPersistenceBrainId()]]),
  ...variants('readLocalWriterRow', [
    ['default', (e) => e.readLocalWriterRow('writer-1')],
    ['lock', (e) => e.transaction((tx: any) => tx.readLocalWriterRow('writer-1', { lock: true }))],
  ]),
  ...variants('insertLocalWriterRow', [
    ['default', (e) => e.insertLocalWriterRow({ id: 'writer-1', lane: 'maintenance', credentialHash: 'hash', grant: { sourceIds: ['default'], operations: null, scopes: [], slugPrefixes: null } })],
  ]),
  ...variants('readTransactionSettings', [['default', (e) => e.transaction((tx: any) => tx.readTransactionSettings(['gbrain.write_attribution']))]]),
  ...variants('applyTransactionSettings', [['default', (e) => e.transaction((tx: any) => tx.applyTransactionSettings(['gbrain.write_attribution'], ['x']))]]),
  ...variants('readLedgerSource', [
    ['default', (e) => e.readLedgerSource(SRC)],
    ['batch', (e) => e.readLedgerSource(SRC, { batch: true })],
  ]),
  ...variants('isFolderRestricted', [['default', (e) => e.isFolderRestricted(SRC, SLUG)]]),
];
