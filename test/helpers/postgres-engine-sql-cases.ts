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
  listReads: 'out-of-scope:list-reads (born in engine-sql/list-reads.ts; pinned by test/list-reads-sql-pin.test.ts and the engine-parity collate files)',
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
  writeMisc: 'out-of-scope:write-misc (born in engine-sql/write-misc.ts; pinned by test/engine-parity/write-misc.test.ts)',
  worktreeClaim: 'out-of-scope:worktree-claim (born in engine-sql/worktree-claim.ts; pinned by test/engine-parity/write-misc.test.ts)',
  writerAdmin: 'out-of-scope:writer-admin (born in engine-sql/writer-admin.ts; pinned by test/engine-parity/writer-admin.test.ts)',
  writerRelease: 'out-of-scope:writer-release (born in engine-sql/writer-release.ts; pinned by test/engine-parity/writer-release.test.ts)',
  publicationJournal: 'out-of-scope:publication-journal (born in engine-sql/publication-journal.ts; pinned by test/engine-parity/bound-write.test.ts)',
  managedOnRust: 'out-of-scope:managed-on-rust (engine-sql/git-durability.ts, git-effects.ts, topology-store.ts, managed-sync-store.ts; pinned by test/engine-parity/managed-on-rust.test.ts and managed-sync-on-rust.test.ts)',
  pagePurgeJournal: 'out-of-scope:page-purge-journal (born in engine-sql/page-purge-journal.ts; pinned by test/engine-parity/page-purge-journal.test.ts)',
  pagePurgeScrubs: 'out-of-scope:page-purge-scrubs (born in engine-sql/purge-stores.ts; pinned by test/engine-parity/page-purge-scrubs.test.ts)',
  purgeReceipt: 'out-of-scope:purge-receipt (born in engine-sql/purge-receipt.ts; pinned by test/engine-parity/purge-receipt-members.test.ts)',
  checkpointValidation: 'out-of-scope:checkpoint-validation (born in engine-sql/checkpoint-validation.ts; pinned by test/engine-parity/checkpoint-validation.test.ts and test/persistence-sync-checkpoint-validation.test.ts)',
  journal: 'out-of-scope:persistence-journal (born in engine-sql/persistence-journal.ts, persistence-claims.ts and persistence-housekeeping.ts; pinned by test/engine-parity/persistence.test.ts and test/persistence-journal-statements.test.ts)',
  pageEmbeddingBudget: 'out-of-scope:page-embedding-budget (born in engine-sql/page-embedding-budget.ts; pinned by test/engine-parity/page-embedding-budget.test.ts and test/page-embedding-budget.test.ts)',
  embeddingInstall: 'out-of-scope:embedding-install (born in engine-sql/embedding-install.ts; pinned by test/engine-parity/embedding-install.test.ts and test/persistence-embedding-effects.test.ts)',
  writeGuards: 'out-of-scope:write-guards (born in engine-sql/write-guards.ts; pinned by test/engine-parity/write-guards.test.ts and test/fold-hook-noop-6712.test.ts)',
  pageVisibility: 'out-of-scope:page-visibility (born in engine-sql/page-visibility.ts; pinned by test/engine-parity/page-visibility.test.ts and test/page-visibility-sql-pin.test.ts)',
  remoteLinks: 'out-of-scope:remote-links (born in engine-sql/remote-links.ts; pinned by test/engine-parity/remote-links.test.ts)',
  largePage: 'out-of-scope:large-page (born in engine-sql/large-page.ts; pinned by test/engine-parity/large-page.test.ts and test/large-page-sql-pin.test.ts)',
  effectScans: 'out-of-scope:persistence-effect-scans (born in engine-sql/persistence-effect-scans.ts; pinned by test/engine-parity/effect-scans.test.ts)',
  ownerScans: 'out-of-scope:persistence-owner-scans (born in engine-sql/persistence-owner-scans.ts; pinned by test/engine-parity/owner-recovery-scans.test.ts)',
  effectWorker: 'out-of-scope:persistence-effect-worker (born in engine-sql/persistence-effect-worker.ts; pinned by test/engine-parity/persistence.test.ts)',
  writerVersions: 'out-of-scope:writer-versions (born in engine-sql/writer-versions.ts; pinned by test/engine-parity/writer-versions.test.ts)',
  persistenceDeclaration: 'out-of-scope:persistence-declaration (born in engine-sql/persistence-declaration.ts; pinned by test/engine-parity/persistence-declaration.test.ts and, for requireSynchronousCommit, test/engine-parity/persistence.test.ts)',
  pageWriteRows: 'out-of-scope:page-write-rows (born in engine-sql/timeline.ts and takes.ts; pinned by test/engine-parity/timeline.test.ts and takes.test.ts)',
  trustFence: 'out-of-scope:trust-fence (born in engine-sql/facts.ts and engine-sql/trust-fence.ts; pinned by test/engine-parity/facts.test.ts, test/engine-parity/trust-fence.test.ts, test/engine-parity/timeline-held-rows.test.ts, test/engine-parity/take-held-rows.test.ts, test/engine-sql-held-take-rows-golden.test.ts and test/fold-hook-noop-6712.test.ts)',
  trustProposals: 'out-of-scope:trust-proposals (born in engine-sql/trust-proposals.ts; pinned by test/engine-parity/trust-proposals.test.ts and test/engine-parity/trust-fence.test.ts)',
  connectGate: 'out-of-scope:connect-gate (born in engine-sql/connect-gate.ts; pinned by test/engine-parity/connect-gate.test.ts and test/cold-read-folded-statements.test.ts)',
  pageBody: 'out-of-scope:page-body (Wave B segmented storage, born in engine-sql/page-body.ts; pinned by test/engine-sql-page-body.test.ts)',
  cycleLocks: 'out-of-scope:cycle-locks (gbrain_cycle_locks leases, born in engine-sql/cycle-locks.ts; pinned by test/engine-parity/cycle-locks.test.ts)',
  callerRawSql: 'out-of-scope:caller-raw-sql (statements callers ran through executeRaw, now typed members; pinned byte-identical by test/engine-sql-caller-raw-sql-pins.test.ts)',
  linkReads: 'out-of-scope:link-reads (born in engine-sql/link-reads.ts; pinned by test/engine-parity/link-reads.test.ts)',
  linkTemporal: 'out-of-scope:search-vector (born in engine-sql/search-vector.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  minionJobsHealth: 'out-of-scope:minion-jobs-health (born in engine-sql/jobs-health.ts; master text pinned by test/n3-sql-move-parity.test.ts, answers compared across engines by test/engine-parity/jobs-health.test.ts)',
  chunkReads: 'out-of-scope:chunk-reads (born in engine-sql/chunk-reads.ts; pinned by test/engine-parity/chunk-reads.test.ts)',
  timelineReads: 'out-of-scope:timeline-reads (born in engine-sql/timeline-reads.ts; pinned by test/engine-parity/timeline-reads.test.ts)',
  fieldUsage: 'out-of-scope:field-usage (born in engine-sql/field-usage.ts; pinned by test/engine-parity/field-usage.test.ts and test/schema-field-usage-typed-members.test.ts)',
  aliasFanoutReads: 'out-of-scope:alias-fanout-reads (born in engine-sql/alias-fanout-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  cliReadsOps: 'out-of-scope:cli-reads (born in engine-sql/cli-reads-ops.ts; pinned by test/engine-parity/cli-reads-ops.test.ts)',
  cliReadsExport: 'out-of-scope:cli-export-reads (born in engine-sql/export-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  cliReadsImport: 'out-of-scope:cli-import-reads (born in engine-sql/cli-reads-import.ts; pinned by test/engine-parity/cli-reads-import.test.ts)',
  wantedLinks: 'out-of-scope:wanted-links (born in engine-sql/wanted-links.ts; pinned by test/engine-parity/wanted-links.test.ts)',
  doctorPersistence: 'out-of-scope:doctor-persistence (born in engine-sql/doctor-persistence.ts; pinned by test/engine-parity/doctor-persistence.test.ts)',
  doctorCheckpoints: 'out-of-scope:doctor-checkpoints (born in engine-sql/doctor-checkpoints.ts; pinned by test/engine-parity/doctor-checkpoints.test.ts)',
  doctorFenceCensus: 'out-of-scope:doctor-fence-census (born in engine-sql/fence-census.ts; pinned by test/engine-parity/doctor-fence-census.test.ts)',
  factsCycle: 'out-of-scope:facts-cycle (born in engine-sql/facts-cycle.ts; pinned by test/engine-parity/facts-cycle.test.ts)',
  factsCycleSites: 'out-of-scope:facts-cycle-sites (born in engine-sql/facts-cycle.ts; pinned by test/engine-parity/facts-cycle-sites.test.ts and test/facts-cycle-sites-sql-pin.test.ts)',
  factsPurge: 'out-of-scope:facts-purge (born in engine-sql/facts-purge.ts; pinned by test/engine-parity/facts-purge.test.ts)',
  factsPurgePlan: 'out-of-scope:facts-purge-plan (born in engine-sql/facts-purge-plan.ts; pinned by test/engine-parity/purge-plan.test.ts and test/purge-plan-sql-pin.test.ts)',
  projectionRebuild: 'out-of-scope:projection-rebuild (born in engine-sql/projection-rebuild.ts; pinned by test/engine-parity/forget-rebuild.test.ts, test/engine-parity/projection-rebuild-steps.test.ts and test/projection-rebuild-sql-pin.test.ts)',
  factsPurgeSites: 'out-of-scope:facts-purge-sites (the purge, held-move and receipt statements of engine-sql/facts-purge.ts; pinned by test/facts-purge-sites-sql-pin.test.ts and test/engine-parity/facts-purge-sites.test.ts)',
  factPurgeSites: 'out-of-scope:fact-purge-sites (the fact purge plan, transaction and segment-storage statements of engine-sql/facts-purge.ts; pinned by test/fact-purge-sites-sql-pin.test.ts and test/engine-parity/fact-purge-sites.test.ts)',
  contradictionsCycle: 'out-of-scope:contradictions-cycle (born in engine-sql/contradictions-cycle.ts; pinned byte-identical by test/family-tail-sites-sql-pin.test.ts and test/engine-parity/family-tail-sites.test.ts)',
  beliefLedger: 'out-of-scope:belief-ledger (born in engine-sql/belief-ledger.ts; pinned by test/engine-parity/belief-ledger.test.ts)',
  beliefPurge: 'out-of-scope:belief-purge (born in engine-sql/belief-purge.ts; pinned by test/engine-parity/belief-purge-probes.test.ts)',
  beliefPurgeLedger: 'out-of-scope:belief-purge-ledger (born in engine-sql/belief-purge-ledger.ts; pinned by test/belief-purge-ledger-sql-pin.test.ts and test/engine-parity/belief-purge-ledger.test.ts)',
  factsTrustSites: 'out-of-scope:facts-trust-sites (write-path and capture statements, born in engine-sql/facts-trust.ts; pinned byte-identical by test/facts-repair-sites-sql-pin.test.ts and test/engine-parity/facts-repair-sites.test.ts)',
  factsRestSites: 'out-of-scope:facts-rest-sites (write-path statements, born in engine-sql/facts-trust.ts; pinned byte-identical by test/facts-rest-sites-sql-pin.test.ts and test/engine-parity/facts-rest-sites.test.ts)',
  factsRecallSites: 'out-of-scope:facts-recall-sites (recall pool statements, born in engine-sql/facts-recall.ts; pinned byte-identical by test/facts-rest-sites-sql-pin.test.ts and test/engine-parity/facts-rest-sites.test.ts)',
  trustWithdrawals: 'out-of-scope:trust-withdrawals (born in engine-sql/trust-withdrawals.ts; pinned by test/engine-parity/trust-withdrawals.test.ts and test/engine-parity/fact-purge-ledger.test.ts)',
  trustWriteGate: 'out-of-scope:trust-write-gate (born in engine-sql/trust-write-gate.ts; pinned by test/engine-parity/trust-write-gate.test.ts)',
  versionReasons: 'out-of-scope:version-reasons (born in engine-sql/version-reasons.ts; pinned by test/engine-parity/versions-raw.test.ts)',
  segmentedPurgeWrites: 'out-of-scope:segmented-purge-writes (born in engine-sql/segmented-purge-writes.ts; pinned byte-identical by test/segmented-purge-writes-sql-pin.test.ts and test/engine-parity/segmented-purge-writes.test.ts)',
  trustTierReads: 'out-of-scope:trust-tier-reads (born in engine-sql/trust-tier-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  trustScan: 'out-of-scope:trust-scan (born in engine-sql/trust-scan.ts; pinned by test/engine-parity/trust-tier-reads.test.ts)',
  openLoops: 'out-of-scope:open-loops (born in engine-sql/open-loops.ts; pinned by test/engine-parity/open-loops.test.ts)',
  decideStore: 'out-of-scope:decide-store (born in engine-sql/decide-store.ts; pinned by test/engine-parity/decide-store.test.ts)',
  minionJobs: 'out-of-scope:minion-jobs (born in engine-sql/jobs.ts and engine-sql/jobs-queue.ts; pinned by test/engine-parity/jobs.test.ts and jobs-queue.test.ts)',
  notifier: 'out-of-scope:notifier (born in engine-sql/notifier.ts; pinned by test/engine-parity/notifier.test.ts and test/engine-sql-caller-raw-sql-pins.test.ts)',
  decideProposals: 'out-of-scope:decide-proposals (born in engine-sql/decide-proposals.ts; pinned by test/engine-parity/decide-proposals.test.ts)',
  extractTakes: 'out-of-scope:extract-takes (born in engine-sql/belief.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  takesReads: 'out-of-scope:takes-reads (born in engine-sql/takes-reads.ts; pinned by test/engine-parity/takes.test.ts, code-eval-salience.test.ts and test/engine-sql-takes-reads.test.ts)',
  identityDecisions: 'out-of-scope:identity-decisions (duplicate people PR 2, born in engine-sql/identity-decisions.ts; pinned by test/engine-parity/pages.test.ts and test/entity-dedupe-decisions.test.ts)',
  ownerOnly: 'out-of-scope:owner-only-marks (catalog and trigger DDL, born in engine-sql/owner-only-marks.ts; pinned by test/engine-parity/owner-only-marks.test.ts)',
  calibrationProfiles: 'out-of-scope:calibration-profiles (decide family group B, born in engine-sql/calibration-profiles.ts; pinned by test/engine-parity/calibration-profiles.test.ts)',
  repairBookkeeping: 'out-of-scope:repair-bookkeeping (statements the repair kinds and doctor checks ran unscoped through executeRaw, born in engine-sql/repair-bookkeeping.ts, managed-sync-orphans.ts, owned-content.ts, op-checkpoint.ts, write-misc.ts, repair-page-reads.ts, alias-orphans.ts, repair-page-scans.ts and repair-plan-scans.ts; pinned by test/engine-parity/repair-bookkeeping.test.ts, repair-runner.test.ts, repair-source-reads.test.ts, repair-page-reads.test.ts, repair-aliases.test.ts, repair-page-scans.test.ts and repair-plan-scans.test.ts)',
  twinMergeMoves: 'out-of-scope:twin-merge-moves (the batch 6b twin-merge moves, born in engine-sql/twin-merge-moves.ts, and the rename alias, born in engine-sql/rename-alias-rows.ts; pinned by test/engine-parity/repair-twin-merge.test.ts)',
  fenceRepairRecords: 'out-of-scope:fence-repair-records (the batch 9 fence repair bookkeeping, born in engine-sql/fence-repair-records.ts; pinned by test/engine-parity/repair-fence-records.test.ts and jobs-status.test.ts)',
  segmentedMirrorEffects: 'out-of-scope:segmented-mirror-effects (the batch 9 segmented-mirror statements, born in engine-sql/segmented-mirror-effects.ts; pinned by test/engine-parity/segmented-mirror-effects.test.ts)',
  memoryMutationReads: 'out-of-scope:memory-mutation-reads (born in engine-sql/memory-mutation-reads.ts; pinned by test/engine-parity/memory-mutation-reads.test.ts and test/memory-mutation-reads-sql-pin.test.ts)',
  withdrawalDiscovery: 'out-of-scope:withdrawal-discovery (born in engine-sql/withdrawal-discovery.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
  withdrawalPages: 'out-of-scope:withdrawal-pages (born in engine-sql/withdrawal-pages.ts; pinned by test/withdrawal-pages-sql-pin.test.ts)',
  withdrawalFence: 'out-of-scope:withdrawal-fence (born in engine-sql/withdrawal-fence.ts; pinned by test/withdrawal-fence-sql-pin.test.ts)',
} as const;

export const DOMAIN_OF: Record<string, string> = {
  'readSourcePurgeEpoch': OOS.callerRawSql,
  'listCorePageRows': OOS.trustTierReads,
  'listPendingCoreEditNotices': OOS.trustTierReads,
  'listTrustScanRows': OOS.trustTierReads,
  'countUnscannedTrustRows': OOS.trustTierReads,
  'readTrustScanCursor': OOS.trustScan,
  'writeTrustScanCursor': OOS.trustScan,
  'listClaimPendingSourceIds': OOS.trustScan,
  'readTrustScanCeilings': OOS.trustScan,
  'readBeliefHistoryRows': OOS.trustTierReads,
  'listVisibleBeliefLifetimes': OOS.trustTierReads,
  'listVersionTrustTiers': OOS.trustTierReads,
  'listVersionReasonWriters': OOS.trustTierReads,
  'listPageRefsByIds': OOS.trustTierReads,
  'listPageTrustTiersByKey': OOS.trustTierReads,
  'lockLivePagesByKey': OOS.trustTierReads,
  'listValidTimeIdentities': OOS.trustTierReads,
  'pickValidTimeEdition': OOS.trustTierReads,
  'listAmendmentsNotApplied': OOS.trustTierReads,
  'readPageVersionEdition': OOS.trustTierReads,
  'readCursorEdition': OOS.trustTierReads,
  'pageAwaitsRederive': OOS.trustTierReads,
  'readLatestVersionId': OOS.versionReasons,
  'stampVersionChangeReason': OOS.versionReasons,
  'deleteRewrittenSegmentDerivations': OOS.segmentedPurgeWrites, 'listPurgeVersionBodies': OOS.segmentedPurgeWrites,
  'readSourceWriteRow': OOS.memoryMutationReads,
  'readWithdrawalDiscovery': OOS.withdrawalDiscovery,
  'listSegmentedPages': OOS.withdrawalPages,
  'invalidateWithdrawnPages': OOS.withdrawalPages,
  'hasWithdrawnFenceClaim': OOS.withdrawalFence,
  'closeOpenLoop': OOS.openLoops,
  'listOpenLoops': OOS.openLoops,
  'countOpenLoopsByCounterpartyEmail': OOS.openLoops,
  'upsertOpenLoop': OOS.openLoops,
  'readBeliefTombstones': OOS.beliefLedger, 'readBeliefRedactions': OOS.beliefLedger, 'readLegacyClaimFingerprints': OOS.beliefLedger, 'insertBeliefEvents': OOS.beliefLedger, 'markBeliefCommits': OOS.beliefLedger, 'readOpenBeliefLifetimes': OOS.beliefLedger, 'endBeliefLifetime': OOS.beliefLedger, 'readBeliefStateRows': OOS.beliefLedger, 'readBeliefFactsById': OOS.beliefLedger, 'bumpSourcePurgeEpoch': OOS.beliefPurge,
  'listDerivedStreamSlugs': OOS.beliefPurgeLedger, 'listMissingPreimages': OOS.beliefPurgeLedger, 'redactPurgedBeliefKeys': OOS.beliefPurgeLedger, 'listBeliefCarrierEvents': OOS.beliefPurgeLedger, 'readBeliefEventValue': OOS.beliefPurgeLedger, 'rewriteBeliefEventFields': OOS.beliefPurgeLedger, 'rechainBeliefPriorHash': OOS.beliefPurgeLedger, 'listBeliefQuotingRows': OOS.beliefPurgeLedger, 'listPageBeliefLifetimes': OOS.beliefPurgeLedger, 'listPagePurgeLiveClaims': OOS.beliefPurgeLedger, 'listPageVersionFenceBodies': OOS.beliefPurgeLedger, 'listLifetimeClaimEvents': OOS.beliefPurgeLedger, 'listPurgeCarrierVersions': OOS.beliefPurgeLedger, 'listKnownBeliefSubjectKeys': OOS.beliefPurgeLedger,
  'hasBeliefEvents': OOS.beliefPurge, 'registerPurgeRedaction': OOS.beliefPurge, 'releasePurgeRedactionsForField': OOS.beliefPurge,
  'hasCoveringFactWithdrawal': OOS.trustWithdrawals,
  'insertFactWithdrawal': OOS.trustWithdrawals,
  'isFactPurged': OOS.trustWithdrawals,
  'readSourcePurgeFlags': OOS.trustWithdrawals,
  'listPurgedTakeRows': OOS.trustWithdrawals,
  'getWriteGateHoldRow': OOS.trustWriteGate,
  'listWriteGateHoldRows': OOS.trustWriteGate,
  'listWriteGateReceiptsFor': OOS.trustWriteGate,
  'upsertPageWriteGateReceipt': OOS.trustWriteGate,
  'upsertWriteGateHold': OOS.trustWriteGate,
  'upsertWriteGateReceipt': OOS.trustWriteGate,
  'listCapacityCounters': OOS.doctorPersistence,
  'readRequestIndexStates': OOS.doctorPersistence,





  'listDecideReceiptStats': OOS.decideStore,
  'listFenceCandidateRecords': OOS.doctorCheckpoints,
  'listDerivedOriginParks': OOS.doctorCheckpoints,
  'readSyncAdmissionSettingRow': OOS.doctorCheckpoints,
  'listFenceCensusSources': OOS.doctorFenceCensus,
  'readFencePassHorizon': OOS.doctorFenceCensus,
  'listFenceCensusPagesById': OOS.doctorFenceCensus,
  'listFenceCensusPagesUpdated': OOS.doctorFenceCensus,
  'listLiveFencePageIds': OOS.doctorFenceCensus,
  'readFenceScanRecord': OOS.doctorFenceCensus,
  'writeFenceScanRecord': OOS.doctorFenceCensus,
  'upsertFenceCandidatePart': OOS.doctorFenceCensus,
  'clearFenceCandidateParts': OOS.doctorFenceCensus,
  'readFenceTrendRecords': OOS.doctorFenceCensus,
  'countFactFingerprintLeftovers': OOS.factsPurge, 'readLiveStoredBody': OOS.factsCycleSites,
  'insertFactPurge': OOS.factsPurge,
  'upsertPagePurges': OOS.factsPurge,
  'listRequestsCarryingClaim': OOS.factsPurgePlan,
  'listRequestsHoldingStagings': OOS.factsPurgePlan,
  'countPurgeProbe': OOS.factsPurgePlan,
  'listPurgeProbeItems': OOS.factsPurgePlan,
  'readChunkKeepState': OOS.projectionRebuild,
  'clearUnkeptChunkVectors': OOS.projectionRebuild,
  'setProjectionChunkerVersion': OOS.projectionRebuild,
  'hasDrainableProjectionJob': OOS.projectionRebuild,
  'readChunkRowsFingerprint': OOS.projectionRebuild,
  'deleteUnkeptChunks': OOS.projectionRebuild,
  'listStaleChunkVectors': OOS.projectionRebuild,
  'clearChunkVectors': OOS.projectionRebuild,
  'readProjectionHead': OOS.projectionRebuild,
  'isDeferredReplacementHeld': OOS.projectionRebuild,
  'renewDeferredReplacementClaim': OOS.projectionRebuild,
  'releaseDeferredReplacementClaim': OOS.projectionRebuild,
  'queuePageProjectionJob': OOS.projectionRebuild,
  'countPendingTextChunks': OOS.projectionRebuild,
  'listPageGitEffectsForStrip': OOS.factsPurgeSites,
  'listPageChangeReasons': OOS.factsPurgeSites,
  'listRequestsRecordingReasons': OOS.factsPurgeSites,
  'listSegmentedPageBodies': OOS.factsPurgeSites,
  'listSegmentedVersionBodies': OOS.factsPurgeSites,
  'setPurgeProbeTimeout': OOS.factsPurgeSites,
  'probePurgeDerivations': OOS.factsPurgeSites,
  'listBeliefEventsForPurgeProbe': OOS.factsPurgeSites,
  'listFactContextsForPurgeProbe': OOS.factsPurgeSites,
  'listPageSourcePathsForPurge': OOS.factsPurgeSites,
  'listNearestFactsForPurge': OOS.factsPurgeSites,
  'countLegacyDerivedPages': OOS.factsPurgeSites,
  'vacuumPurgedTables': OOS.factsPurgeSites,
  'listPageProseHits': OOS.factsPurgeSites,
  'readPurgeReceiptSourcePath': OOS.factsPurgeSites,
  'countPagePurgeTombstones': OOS.factsPurgeSites,
  'readDeletePageRequest': OOS.factsPurgeSites,
  'listPurgeEffects': OOS.factsPurgeSites,
  'countPurgeFingerprintResidue': OOS.factsPurgeSites,
  'listStagingPartEdges': OOS.factPurgeSites,
  'listStagingsHoldingClaim': OOS.factPurgeSites,
  'purgeSubjectPageLive': OOS.factPurgeSites,
  'listPurgePagesById': OOS.factPurgeSites,
  'countPurgeVersionsCarryingClaim': OOS.factPurgeSites,
  'countPurgeReviewRows': OOS.factPurgeSites,
  'listPurgeStreamSlugs': OOS.factPurgeSites,
  'findPurgeBlockedPublication': OOS.factPurgeSites,
  'listPagesForPurgeRewrite': OOS.factPurgeSites,
  'updatePageBodyForPurge': OOS.factPurgeSites,
  'setPurgeVersionBody': OOS.factPurgeSites,
  'redactVersionChangeReasons': OOS.factPurgeSites,
  'listSegmentedVersionsForPurge': OOS.factPurgeSites,
  'abortPurgedStagings': OOS.factPurgeSites,
  'deletePurgedStagingParts': OOS.factPurgeSites,
  'deletePageViewDigests': OOS.factPurgeSites,
  'deleteUnreferencedPurgedTexts': OOS.factPurgeSites,
  'listPurgeMatchCandidates': OOS.factPurgeSites,
  'lockPurgeSource': OOS.factPurgeSites,
  'insertHoldingPagePurges': OOS.factPurgeSites,
  'insertTakePurge': OOS.factPurgeSites,
  'deletePurgedTakes': OOS.factPurgeSites,
  'deletePurgeReviewQueue': OOS.factPurgeSites,
  'deletePurgeReviewProposals': OOS.factPurgeSites,
  'deletePurgeDecideProposals': OOS.factPurgeSites,
  'deletePurgeTrustProposals': OOS.factPurgeSites,
  'deletePurgeOpenLoops': OOS.factPurgeSites,
  'deletePurgeWriteGateHolds': OOS.factPurgeSites,
  'deletePurgeWriteGateReceipts': OOS.factPurgeSites,
  'deletePurgeTakeProposals': OOS.factPurgeSites,
  'blankPurgeCoreEditNotices': OOS.factPurgeSites,
  'deletePurgedFacts': OOS.factPurgeSites,
  'deletePurgedChunks': OOS.factPurgeSites,
  'listPurgedPageRevisions': OOS.factPurgeSites,
  'insertPurgeEffects': OOS.factPurgeSites,
  'listActiveFactsForEntity': OOS.factsCycle,
  'loadPurgeTarget': OOS.factsPurge,
  'planFactPurgeIds': OOS.factsPurge,
  'readFactSubject': OOS.factsCycle,
  'cliReads': OOS.helper,
  'listAccessPolicySourceIds': OOS.cliReadsExport,
  'listExportPageKeys': OOS.cliReadsExport,
  'listExportWithdrawals': OOS.cliReadsExport,
  'listForcedCutSeqs': OOS.cliReadsExport,
  'normalizeFenceLines': OOS.cliReadsExport,
  'readBodyManifestMeta': OOS.cliReadsExport,
  'readBodyManifestOutline': OOS.cliReadsExport,
  'readBodyManifestRows': OOS.cliReadsExport,
  'readExportPageRows': OOS.cliReadsExport,
  'readExportWithdrawalLedgerBytes': OOS.cliReadsExport,
  'readSegmentedPageHead': OOS.cliReadsExport,
  'readSegmentedVersionBodyBytes': OOS.cliReadsExport,
  'setLocalStatementTimeout': OOS.cliReadsExport,
  'scanExactBatch': OOS.cliReadsOps,
  'nextLivePageAfter': OOS.cliReadsOps,
  'listUnattributedFacts': OOS.cliReadsOps,
  'listWantedPages': OOS.cliReadsOps,
  'listHeldFenceCells': OOS.cliReadsOps,
  'readFenceOverlayRows': OOS.cliReadsOps,
  'listSourceRecords': OOS.cliReadsImport,
  'readSourceIncarnation': OOS.cliReadsImport,
  'readGitHoldRecords': OOS.callerRawSql,
  'readReflexLiveKeys': OOS.callerRawSql,
  'readReflexPages': OOS.callerRawSql,
  'readGitHoldRetryRequest': OOS.callerRawSql,
  'readGitHoldReportInputs': OOS.callerRawSql,
  'lockGitHoldSummary': OOS.callerRawSql,
  'adjustGitHoldSummary': OOS.callerRawSql,
  'readGitHoldRow': OOS.callerRawSql,
  'writeGitHoldRow': OOS.callerRawSql,
  'replaceGitHoldRow': OOS.callerRawSql,
  'deleteGitHoldRow': OOS.callerRawSql,
  'countGitHolds': OOS.callerRawSql,
  'readGitHoldListingRows': OOS.callerRawSql,
  'readGitHoldCodeCountRows': OOS.callerRawSql,
  'readGitImageHoldCountRows': OOS.callerRawSql,
  'readSyncConversionRows': OOS.callerRawSql,
  'recordSyncConversion': OOS.callerRawSql,
  'readSyncPassRow': OOS.callerRawSql,
  'readLiveSyncPassRows': OOS.callerRawSql,
  'writeSyncPassRow': OOS.callerRawSql,
  'readWriteWatermarkRow': OOS.callerRawSql,
  'readSourceCheckoutRoot': OOS.callerRawSql,
  'readUnembeddedPageSummary': OOS.callerRawSql,
  'hasCompanyBrainReceipt': OOS.cliReadsImport,
  'readGuestSourceRow': OOS.cliReadsImport,
  'listGuestSourceIds': OOS.cliReadsImport,
  'readPageTrustRows': OOS.cliReadsImport,
  'readRowTrustRows': OOS.cliReadsImport,
  'readDatabaseClock': OOS.cliReadsImport,
  'lockRegisteredSourceIds': OOS.wantedLinks,
  'replaceWantedLinkRows': OOS.wantedLinks,
  'searchRead': OOS.helper,
  'twinRead': OOS.helper,
  'engineRead': OOS.helper,
  'decideRead': OOS.helper, 'timelineBoundedRead': OOS.helper,
  'countOnboardSignal': OOS.stats,
  'linkRead': OOS.helper,
  'readLinkContextMatches': OOS.linkReads,
  'readLinkContextOriginPages': OOS.linkReads,
  'chunkRead': OOS.helper,
  'hasUnsealedPages': OOS.chunkReads,
  'timelineRead': OOS.helper,
  'sampleEffectiveDates': OOS.timelineReads,
  'sampleEffectiveDateSources': OOS.timelineReads,
  'readMaxTimelineEntryId': OOS.timelineReads,
  'listStoredTimelineRowsOrdered': OOS.timelineReads,
  'deleteTimelineRows': OOS.timelineReads,
  'storedTimelineRowsByPageIds': OOS.timelineReads,
  'countSegmentedTimelinePages': OOS.timelineReads,
  'insertRemirrorEffects': OOS.segmentedMirrorEffects,
  'readRemirrorEffects': OOS.segmentedMirrorEffects,
  'listSourceCheckpointRecords': OOS.fenceRepairRecords,
  'insertOpCheckpointIfAbsent': OOS.fenceRepairRecords,
  'upsertFenceTrendRunRecord': OOS.fenceRepairRecords,
  'countTimelineCommentMarkupRows': OOS.timelineReads,
  'listTimelineOrphanPages': OOS.timelineReads,
  'readFieldUsageSamples': OOS.fieldUsage,
  'aliasFanoutRead': OOS.helper,
  'resolveCaseSensitiveAliases': OOS.aliasFanoutReads,
  'readPageTitle': OOS.aliasFanoutReads,
  'readPageAliasRows': OOS.aliasFanoutReads,
  'readEntityAliasRows': OOS.aliasFanoutReads,
  'listSlugAliases': OOS.callerRawSql,
  'readEntityOpenLoops': OOS.openLoops,
  'countSearchVectorRows': OOS.linkTemporal,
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
  'readPageOrigin': OOS.writeGuards,
  'listRevivalPages': OOS.writeGuards,
  'sealImportedPage': OOS.writeGuards,
  'readPageIndexingState': OOS.writeGuards,
  'readPageEmbeddingBudget': OOS.pageEmbeddingBudget,
  'recordPageEmbeddingHold': OOS.pageEmbeddingBudget,
  'openPageEmbeddingHold': OOS.pageEmbeddingBudget,
  'reservePageEmbedding': OOS.pageEmbeddingBudget,
  'settlePageEmbeddingReservation': OOS.pageEmbeddingBudget,
  'readEmbeddingCompletion': OOS.embeddingInstall,
  'lockEffectClaimRow': OOS.embeddingInstall,
  'lockEmbeddingSwitch': OOS.embeddingInstall,
  'installChunkEmbeddings': OOS.embeddingInstall,
  'readPageHiddenFromCaller': OOS.pageVisibility,
  'readPageWorldVisible': OOS.pageVisibility,
  'readCallerPageAccess': OOS.pageVisibility,
  'readWriteVisibilityProbe': OOS.pageVisibility,
  'readWriterSlugFence': OOS.pageVisibility,
  'setEffectTransactionLimits': OOS.remoteLinks,
  'readOwnedLinks': OOS.remoteLinks,
  'deleteOwnedLinks': OOS.remoteLinks,
  'readLinkTargetPages': OOS.remoteLinks,
  'rearmLinksEffects': OOS.remoteLinks,
  'readStoredBodyBytes': OOS.largePage,
  'readPageBodySizes': OOS.largePage,
  'hasSegmentStorage': OOS.writeGuards,
  'removeTimelineRows': OOS.pageWriteRows,
  'updateTimelineDetails': OOS.pageWriteRows,
  'matchTakeRows': OOS.pageWriteRows,
  'deleteTakeRows': OOS.pageWriteRows,
  'listFenceRetireCandidates': OOS.trustFence,
  'readFactPreimages': OOS.callerRawSql,
  'restoreFactPreimage': OOS.callerRawSql, 'listFactIdsBySourcePrefix': OOS.callerRawSql, 'expireFactRows': OOS.callerRawSql, 'readGenerationRestored': OOS.callerRawSql, 'clearTieHeldGenerationRows': OOS.callerRawSql,


  'insertTrustProposal': OOS.trustProposals,
  'getTrustProposal': OOS.trustProposals,
  'listTrustProposals': OOS.trustProposals,
  'hasPersistenceTable': OOS.connectGate,
  'listManagedRootBindings': OOS.connectGate,
  // Group A (decide store)
  'readDecideState': OOS.decideStore,
  'upsertDecideState': OOS.decideStore,
  'deleteDecideState': OOS.decideStore,
  'ensureDecideState': OOS.decideStore,
  'insertDecideSpend': OOS.decideStore,
  'dailyDecideSpend': OOS.decideStore,
  'listDecideSpendBySlot': OOS.decideStore,
  'insertDecideReceipts': OOS.decideStore,
  'pruneDecideReceipts': OOS.decideStore,
  
  'decideSlotUsage': OOS.decideStore,
  'decideConflictNoEntityCounts': OOS.decideStore,
  'listDecideReplayReceipts': OOS.decideStore,
  'listDecideResolvedModels': OOS.decideStore,
  'listDecideMixedModelDecisions': OOS.decideStore,
  'insertDecideCalibration': OOS.decideStore,
  'storeDecideQualification': OOS.decideStore,
  'listDecideCalibrations': OOS.decideStore,
  'getDecideCalibration': OOS.decideStore,
  'setDecideCalibrationRetired': OOS.decideStore,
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
  'ownRawRead': OOS.helper,
  'lockingPreparationRead': OOS.helper,
  'configRead': OOS.helper,
  'cleanupSql': OOS.helper,
  'engineSqlRead': OOS.helper,
  'jitOffRead': OOS.helper,
  'readTransaction': OOS.helper,
  'connect': OOS.lifecycle,
  'connectedDatabaseUrl': OOS.lifecycle,
  'disconnect': OOS.lifecycle,
  'disconnectInternal': OOS.helper,
  'initSchema': OOS.lifecycle,
  'holdSchemaMigrationLock': OOS.lifecycle,
  'ownerOnlyMarkTriggers': OOS.ownerOnly,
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
  'readQueueHealthSignals': OOS.minionJobsHealth,
  'listWaitingByQueue': OOS.minionJobsHealth,
  'readQueueDivergence': OOS.minionJobsHealth,
  'listQueueWedgeCounts': OOS.minionJobsHealth,
  'listPrivateQueueHealth': OOS.minionJobsHealth,
  'readWedgeSignals': OOS.minionJobsHealth,
  'readOldestWaitingAge': OOS.minionJobsHealth,
  'listStuckActiveJobsByName': OOS.minionJobsHealth,
  // oauth_clients rows (engine-sql/oauth-clients.ts)
  'readOauthClient': OOS.minionJobs,
  'planFactPurgeTakes': OOS.takesReads, 'readLivePageIdBySlug': OOS.extractTakes, 'findTakeId': OOS.extractTakes,
  // decide family, group B: calibration profiles
  'getLatestCalibrationProfile': OOS.calibrationProfiles,
  'insertCalibrationProfile': OOS.calibrationProfiles,
  'purgeCalibrationProfilesByWave': OOS.calibrationProfiles,
  // cycle locks (retry/direct-pool transport differs per method; the lease statements are pinned by the parity cases)
  'acquireCycleLock': OOS.cycleLocks, 'refreshCycleLock': OOS.cycleLocks, 'releaseCycleLock': OOS.cycleLocks,
  'readCycleLocks': OOS.cycleLocks, 'deleteCycleLock': OOS.cycleLocks, 'deleteCycleLockIfStale': OOS.cycleLocks,
  'takePageEmbeddingLease': OOS.cycleLocks, 'renewPageEmbeddingLease': OOS.cycleLocks, 'releasePageEmbeddingLease': OOS.cycleLocks, 'readOpCheckpointRecord': OOS.repairBookkeeping,
  'requestGitHoldRetry': OOS.repairBookkeeping,
  // sources
  'listAllSources': 'sources', 'listSourceLocalPaths': 'sources', 'updateSourceConfig': 'sources', 'markSourceSynced': 'sources', 'advanceSyncCheckpoint': 'sources',
  'listLocalPathSources': 'sources', 'listImportOriginDirs': 'sources', 'sampleImportedDirSlugs': 'sources', 'sampleDefaultHashTwinSlugs': 'sources', 'listActiveSourceConfigs': 'sources', 'readOwnerOnlySourcesPresent': OOS.callerRawSql, 'readOwnerOnlySourceConfig': OOS.callerRawSql, 'listSourceRoutingRows': 'sources', 'countDefaultSourceSplit': 'sources', 'getSource': 'sources', 'readSourceRow': 'sources', 'lockSourceRow': 'sources', 'lockSourceForUpdate': 'sources',
  'listLiveSlugSourceIds': OOS.listReads,
  'resolveChainAnchorRows': OOS.listReads, 'insertSource': 'sources', 'readPageSizeRows': 'sources', 'holdPageEmbedding': 'sources',
  // files
  'upsertFile': 'files', 'getFile': 'files', 'listFilesForPage': 'files', 'listFiles': 'files',
  'listLiveChunksByIds': OOS.contradictionsCycle,
  'listLiveTakesByIds': OOS.contradictionsCycle,
  // chunks
  'upsertChunks': 'chunks', 'sealChunks': 'chunks', 'getChunks': 'chunks', 'getChunkPage': 'chunks', 'getChunkWindows': 'chunks', 'countStaleChunks': 'chunks', 'sumStaleChunkChars': 'chunks',
  'setPageEmbeddingSignature': 'chunks', 'invalidateStaleSignatureEmbeddings': 'chunks',
  'invalidateContentDriftEmbeddings': 'chunks', 'listStaleChunks': 'chunks',
  'countChunklessPagesWithContent': 'chunks', 'listChunklessPagesWithContent': 'chunks', 'deleteChunks': 'chunks',
  'readEmbeddingStateCounts': 'chunks', 'listEmbeddingStateRows': 'chunks', 'allocateBodyOccurrenceIds': OOS.pageBody, 'stageSegmentTexts': OOS.pageBody, 'readSegmentTexts': OOS.pageBody, 'stageManifestRows': OOS.pageBody, 'readManifest': OOS.pageBody, 'readSegmentedEmbedPage': OOS.pageBody, 'stageSegmentChunks': OOS.pageBody, 'createSegmentedPageShell': OOS.pageBody, 'flipBodyGeneration': OOS.pageBody, 'sealSegmentedPage': OOS.pageBody, 'openBodyStaging': OOS.pageBody, 'setBodyStagingState': OOS.pageBody, 'sweepSegments': OOS.pageBody,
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
  'searchKeyword': 'cjk-search', 'searchKeywordChunks': 'cjk-search', 'searchTitles': OOS.search, 'countKeywordPages': OOS.search, 'searchKeywordPages': OOS.search, 'searchVector': OOS.search, 'explainVectorSearch': OOS.search,
  'relationalFanout': OOS.enrichment, 'relationalChainHop': OOS.enrichment, 'getBacklinkCounts': OOS.enrichment, 'getAdjacencyBoosts': OOS.enrichment,
  'getContentFlagsByPageIds': OOS.enrichment, 'getUnverifiedExtractionPageIds': OOS.enrichment,
  'getEffectiveDates': OOS.enrichment, 'getSalienceScores': OOS.enrichment, 'resolveAliases': OOS.enrichment,
  'getStats': OOS.stats, 'getHealth': OOS.stats,
  'getConfig': OOS.config, 'setConfig': OOS.config, 'unsetConfig': OOS.config, 'listConfigKeys': OOS.config, 'getAllConfig': OOS.config, 'getConfigValues': OOS.config,
  // import guards (typed reads and writes the default import path runs)
  // persistence declaration (the typed protocol-2 declaration every managed write transaction runs first)
  'declarePersistence': OOS.persistenceDeclaration,
  'requireSynchronousCommit': OOS.persistenceDeclaration,
  'readManagedModeRows': OOS.importGuards, 'getSourceStrictness': OOS.importGuards, 'readPersistenceBrainId': OOS.importGuards,
  'readLocalWriterRow': OOS.importGuards, 'listLocalWriters': OOS.importGuards, 'insertLocalWriterRow': OOS.importGuards, 'readTransactionSettings': OOS.importGuards,
  'applyTransactionSettings': OOS.importGuards, 'readCurrentWriteTrust': OOS.importGuards, 'setWriteContext': OOS.importGuards, 'beginSnapshotRead': OOS.importGuards, 'readLedgerSource': OOS.importGuards, 'isFolderRestricted': OOS.importGuards, 'listCoveredSources': OOS.extractTakes, 'readLiveMember': OOS.callerRawSql, 'readFolderAccess': OOS.callerRawSql, 'listFactProvenance': OOS.callerRawSql,
  'readMayActFor': OOS.callerRawSql,
  'readAudiencePrincipals': OOS.callerRawSql,
  'readAccessMembers': OOS.callerRawSql,
  'revokeLocalWriterRow': OOS.callerRawSql,
  'listAccessTokens': OOS.writeMisc,
  'readScopeSourceConfigs': OOS.callerRawSql,
  'readLinkedMember': OOS.callerRawSql, 'readLivePageFrontmatter': OOS.callerRawSql, 'readPrivateOnlySlugs': OOS.callerRawSql,
  // the page-write reads and upkeep that belong to no other domain
  'readSourceState': OOS.writeMisc,
  'hasSharedSkillPack': OOS.writeMisc,
  'readOpCheckpointKeys': OOS.writeMisc,
  'readOpCheckpointRecords': OOS.callerRawSql,
  'writeOpCheckpointRecords': OOS.callerRawSql,
  'readStoredConfigValue': OOS.callerRawSql,
  'readAdmittedWriteRequests': OOS.callerRawSql,
  'writeSyncAdmissionStamp': OOS.callerRawSql,
  'readSyncAdmissionEffects': OOS.callerRawSql,
  'deleteOpCheckpoint': OOS.writeMisc,
  'purgeStaleAppliedCaptures': OOS.writeMisc,
  'readHealthMemoClock': OOS.writeMisc,
  'listSynopsisSourceIds': OOS.writeMisc,
  'readAdmissionSource': OOS.writeMisc,
  'sharedSkillPackTablePresent': OOS.writeMisc,
  'listSharedSkillPackRoots': OOS.writeMisc,
  'getWorktreeBinding': OOS.writeMisc,
  'worktreeClaimStore': OOS.worktreeClaim,
  'readWriterAdminState': OOS.writerAdmin,
  'writerAdminStore': OOS.writerAdmin,
  'writerReleaseStore': OOS.writerRelease,
  'addPersistenceCounters': OOS.writerRelease,
  'publicationJournalStore': OOS.publicationJournal, 'gitDurabilityStore': OOS.managedOnRust, 'topologyStore': OOS.managedOnRust, 'groupPublishStore': OOS.managedOnRust, 'runSyncStatement': OOS.managedOnRust,
  'persistenceUpkeepStore': OOS.callerRawSql,
  'readWorktreeManifest': OOS.writerAdmin,
  'readIncompleteSyncReceipt': OOS.checkpointValidation,
  'readOpenPassWork': OOS.checkpointValidation,
  'readIncompleteSyncReceiptRows': OOS.checkpointValidation,
  'listRequestsForSlugs': OOS.pagePurgeJournal,
  'readJournalCeiling': OOS.pagePurgeJournal,
  'sweepJournalChunk': OOS.pagePurgeJournal,
  'readEffectBytes': OOS.pagePurgeJournal,
  'redactWriteRequestRow': OOS.pagePurgeJournal,
  'releaseTerminalBytes': OOS.pagePurgeJournal,
  'deletePurgedFeedbackRows': OOS.pagePurgeScrubs,
  'deletePurgedNameStoreRows': OOS.pagePurgeScrubs,
  'clearQueryCache': OOS.pagePurgeScrubs,
  'relationExists': OOS.purgeReceipt,
  'readDerivationPurgeState': OOS.purgeReceipt,
  'listDerivationClaimForms': OOS.callerRawSql,
  'recordDerivationPurgeRow': OOS.callerRawSql,
  // The walk's SQL stays in page-body/segment-derive.ts (runDerivationSweep); test/derivation-sweep-sql-pin.test.ts pins it.
  'continueDerivationSweep': OOS.callerRawSql,
  'hasExtractedEvents': OOS.writeMisc,
  'listActiveAccessMembers': OOS.writeMisc,
  'hasLabelledOnlyMember': OOS.writeMisc,
  'hasNonOwnerAccessHolder': OOS.writeMisc,
  'expireMemoryProposals': OOS.writeMisc,
  'attachSourcePath': OOS.writeMisc,
  'listAwaitingMemoryProposals': OOS.writeMisc, 'readMemoryProposal': OOS.writeMisc,
  'purgeMemoryProposals': OOS.writeMisc, 'readPendingProposalSummary': OOS.writeMisc,
  'listMemoryProposalRows': OOS.writeMisc,
  'listOwnerProposalRows': OOS.writeMisc,
  'writeMiscReads': OOS.helper, 'writeMiscRead': OOS.helper,
  // the write journal (typed admission, claim, completion, limit and hold reads)
  'readJournalLimitRows': OOS.journal, 'listFenceHoldRows': OOS.journal,
  'readWriteRequest': OOS.journal, 'readWriteRequestById': OOS.journal, 'readWriteRequestProgress': OOS.journal, 'countOutstandingBySource': OOS.journal, 'readWorktreeAdmission': OOS.journal, 'completeSyncedRefresh': OOS.journal,
  'hasDeferralRoom': OOS.journal, 'readRefreshTiming': OOS.journal, 'countHeldBehindImport': OOS.journal, 'ownsSchemaTables': OOS.journal, 'readCounterRows': OOS.journal, 'readAdmissionRate': OOS.journal,
  'lockPersistenceCounters': OOS.journal, 'lockGenerationKey': OOS.journal, 'readLiveGenerationRow': OOS.journal, 'listHeldGenerationRows': OOS.journal,
  'readOAuthClientWriteGrant': OOS.journal, 'readAccessTokenWriteGrant': OOS.journal, 'shareLockWriteCredential': OOS.journal,
  'insertWriteRequest': OOS.journal, 'stampWriteClaim': OOS.journal, 'lockWriteRequest': OOS.journal, 'completeWriteRow': OOS.journal, 'insertWriteRequestGroup': OOS.journal, 'readWriteRequestsByRequestIds': OOS.journal,
  'readOwnerHostBinding': OOS.journal, 'lockWriteRequestsById': OOS.journal, 'compactTerminalIntent': OOS.journal, 'listWriteRequestRows': OOS.journal,
  'cancelWriteRow': OOS.journal,
  'insertPublicationEffects': OOS.journal,
  'insertWithdrawalEffects': OOS.journal,
  'listHostConsumerRows': OOS.journal,
  'stampWorktreeHeartbeats': OOS.journal, 'readIgnoredPrivacyLabelPages': OOS.entityReads,
  'readSourceMembership': OOS.journal, 'findTopologyChanges': OOS.journal, 'readTopologyChangeDigest': OOS.journal, 'renewWriteClaim': OOS.journal, 'releaseUnpublishedClaim': OOS.journal, 'expireStaleWriteClaims': OOS.journal, 'storeSegmentDerivationsIfLive': OOS.callerRawSql,
  'hasClaimableWrite': OOS.journal, 'selectClaimableWrite': OOS.journal, 'selectClaimableLaneHead': OOS.journal, 'stampLaneHeadClaim': OOS.journal, 'reclaimReleasedWrite': OOS.journal, 'chargeTransientInterruption': OOS.journal, 'directRawSql': OOS.helper,
  'readTopologyChange': OOS.journal, 'insertTopologyChange': OOS.journal, 'listTopologyRecoveries': OOS.journal,
  'claimHousekeepingTurn': OOS.journal, 'completeHousekeepingTurn': OOS.journal, 'readReceiptBudget': OOS.journal,
  'listCompactableReceipts': OOS.journal, 'listWriteRequestsByRequestIds': OOS.journal, 'readNotifierStatusRows': OOS.notifier, 'hasNotifierCoverage': OOS.notifier,
  'readCapacityForecastInputs': OOS.journal,
  'deleteProjectionJob': OOS.journal,
  'readSegmentedGateEvidence': OOS.writerVersions, 'readRequestEffects': OOS.effectScans,
  'listOverdueHeldWrites': OOS.ownerScans, 'listOwnerRecoveryHeads': OOS.ownerScans, 'listSourceLastCommits': OOS.ownerScans,
  'stampEffectClaim': OOS.effectWorker, 'renewEffectClaim': OOS.effectWorker, 'completeEffectRow': OOS.effectWorker, 'failEffectRow': OOS.effectWorker, 'lockEffectGuard': OOS.effectWorker, 'probeIdleWork': OOS.effectWorker,
  'logIngest': OOS.ingest, 'getIngestLog': OOS.ingest,
  'logEvalCandidate': OOS.eval, 'listEvalCandidates': OOS.eval, 'deleteEvalCandidatesBefore': OOS.eval,
  'logEvalCaptureFailure': OOS.eval, 'listEvalCaptureFailures': OOS.eval,
  'getDreamVerdict': OOS.dream, 'putDreamVerdict': OOS.dream, 'sweepDreamVerdicts': OOS.dream,
  'putRawData': OOS.raw, 'getRawData': OOS.raw,
  // Group C: decide proposals and review proposals
  'insertDecideProposal': OOS.decideProposals,
  'getDecideProposal': OOS.decideProposals,
  'listDecideProposalIds': OOS.decideProposals,
  'listDecideProposals': OOS.decideProposals,
  'transitionDecideProposal': OOS.decideProposals,
  'listDecideProposedPairs': OOS.decideProposals,
  'insertDecideReviewProposal': OOS.decideProposals,
  'listDecideReviewProposals': OOS.decideProposals,
  'getDecideReviewProposal': OOS.decideProposals,
  'transitionDecideReviewProposal': OOS.decideProposals,
  'listDecideReviewProposalIds': OOS.decideProposals,
  'readProposalReviewRates': OOS.decideProposals,
  'listDueDecideReviewQueue': OOS.decideProposals,
  'applyDecideReviewQueue': OOS.decideProposals,
  'listDueDecideSweepDeferred': OOS.decideProposals,
  'applyDecideSweepDeferred': OOS.decideProposals,
  'listLivePageTitles': OOS.factsTrustSites,
  'computeFactFingerprints': OOS.factsTrustSites,
  'listDerivedRows': OOS.factsRestSites,
  'expireDerivedFacts': OOS.factsRestSites,
  'deactivateDerivedTakes': OOS.factsRestSites,
  'softDeleteDerivedPages': OOS.factsRestSites,
  'markNeedsRederive': OOS.factsRestSites,
  'expireFactSuperseded': OOS.factsRestSites,
  'expireFactAtDate': OOS.factsRestSites,
  'readFactActivity': OOS.factsRestSites,
  'listSlotRows': OOS.factsRecallSites,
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
const JOURNAL_REQUEST = 'b0000000-0000-4000-8000-0000000000b1';
const JOURNAL_KEYS = ['brain', 'principal:local_cli:writer-1'];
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
  ...variants('listLocalPathSources', [['default', (e) => e.listLocalPathSources()]]),
  ...variants('listSourceRoutingRows', [['default', (e) => e.listSourceRoutingRows()]]),
  ...variants('countDefaultSourceSplit', [['default', (e) => e.countDefaultSourceSplit()]]),
  ...variants('updateSourceConfig', [['default', (e) => e.updateSourceConfig(SRC, { federated: true })]]),
  ...variants('markSourceSynced', [['default', (e) => e.markSourceSynced(SRC)]]),
  ...variants('listImportOriginDirs', [['default', (e) => e.listImportOriginDirs(SRC)]]),
  ...variants('sampleImportedDirSlugs', [['default', (e) => e.sampleImportedDirSlugs(SRC, ['file:///notes'])]]),
  ...variants('sampleDefaultHashTwinSlugs', [['default', (e) => e.sampleDefaultHashTwinSlugs(SRC)]]),
  ...variants('listActiveSourceConfigs', [['default', (e) => e.listActiveSourceConfigs()]]),
  ...variants('advanceSyncCheckpoint', [['default', (e) => e.advanceSyncCheckpoint({ sourceId: SRC, incarnation: '00000000-0000-4000-8000-000000000000', commit: 'c1', from: null, acceptAtCommit: false, slugMode: 'git-root', keepPinnedSlugMode: false })]]),
  ...variants('getSource', [['default', (e) => e.getSource(SRC)]]),
  ...variants('readSourceRow', [['default', (e) => e.readSourceRow(SRC)]]),
  ...variants('lockSourceRow', [['default', (e) => e.lockSourceRow(SRC)]]),
  ...variants('lockSourceForUpdate', [['default', (e) => e.lockSourceForUpdate(SRC)]]),
  ...variants('insertSource', [['default', (e) => e.insertSource({ id: SRC, name: SRC, local_path: '/srv/brain/src', config: { federated: true } })]]),
  ...variants('readPageSizeRows', [['default', (e) => e.readPageSizeRows(SRC, 1048576, null)], ['slugs', (e) => e.readPageSizeRows(SRC, 1048576, ['notes/a'])]]),
  ...variants('holdPageEmbedding', [['default', (e) => e.holdPageEmbedding(1, 'awaiting_approval')]]),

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
  ...variants('listLocalWriters', [
    ['default', (e) => e.listLocalWriters({ before: null, limit: 2 })],
    ['before', (e) => e.listLocalWriters({ before: '00000000-0000-4000-8000-000000000002', limit: 2 })],
  ]),
  ...variants('insertLocalWriterRow', [
    ['default', (e) => e.insertLocalWriterRow({ id: 'writer-1', lane: 'maintenance', credentialHash: 'hash', grant: { sourceIds: ['default'], operations: null, scopes: [], slugPrefixes: null } })],
  ]),
  ...variants('readTransactionSettings', [['default', (e) => e.transaction((tx: any) => tx.readTransactionSettings(['gbrain.write_attribution']))]]),
  ...variants('applyTransactionSettings', [['default', (e) => e.transaction((tx: any) => tx.applyTransactionSettings(['gbrain.write_attribution'], ['x']))]]),
  ...variants('readCurrentWriteTrust', [['default', (e) => e.transaction((tx: any) => tx.readCurrentWriteTrust())]]),
  ...variants('readLedgerSource', [
    ['default', (e) => e.readLedgerSource(SRC)],
    ['batch', (e) => e.readLedgerSource(SRC, { batch: true })],
  ]),
  ...variants('isFolderRestricted', [['default', (e) => e.isFolderRestricted(SRC, SLUG)]]),
  ...variants('readFactPreimages', [['default', (e) => e.readFactPreimages(SRC, [3, 1])]]),
  ...variants('listFactIdsBySourcePrefix', [['default', (e) => e.listFactIdsBySourcePrefix(SRC, 'conversations/c', 'cli:extract-conversation-facts')]]),
  ...variants('expireFactRows', [['default', (e) => e.expireFactRows(SRC, [3, 4])]]),
  ...variants('restoreFactPreimage', [['default', (e) => e.restoreFactPreimage(SRC, { id: 3, fact: 'f', visibility: 'private', expired_at: null, valid_until: null, superseded_by: null, consolidated_at: null, consolidated_into: null, row_num: 1 })]]),
  ...variants('readGenerationRestored', [['default', (e) => e.readGenerationRestored({ sourceId: SRC, kind: 'consolidation', ownerKey: 'entity:a:cluster:1' })]]),
  ...variants('clearTieHeldGenerationRows', [['default', (e) => e.clearTieHeldGenerationRows(SRC, 'consolidation', 'entity:a:cluster:')]]),
  ...variants('readFactPreimages', [['default', (e) => e.readFactPreimages(SRC, [3, 1])]]),
  ...variants('listFactIdsBySourcePrefix', [['default', (e) => e.listFactIdsBySourcePrefix(SRC, 'conversations/c', 'cli:extract-conversation-facts')]]),
  ...variants('expireFactRows', [['default', (e) => e.expireFactRows(SRC, [3, 4])]]),
  ...variants('restoreFactPreimage', [['default', (e) => e.restoreFactPreimage(SRC, { id: 3, fact: 'f', visibility: 'private', expired_at: null, valid_until: null, superseded_by: null, consolidated_at: null, consolidated_into: null, row_num: 1 })]]),
  ...variants('readGenerationRestored', [['default', (e) => e.readGenerationRestored({ sourceId: SRC, kind: 'consolidation', ownerKey: 'entity:a:cluster:1' })]]),
  ...variants('clearTieHeldGenerationRows', [['default', (e) => e.clearTieHeldGenerationRows(SRC, 'consolidation', 'entity:a:cluster:')]]),
  ...variants('listFenceHoldRows', [
    ['all', (e) => e.listFenceHoldRows([SRC], ['fact_fence', 'take_fence'])],
    ['owner', (e) => e.listFenceHoldRows([SRC], ['fact_fence', 'take_fence'], 'page:people/alice-example')],
  ]),
  ...variants('lockGenerationKey', [['default', (e) => e.transaction((tx: any) => tx.lockGenerationKey('fact_fence:default:page:people/alice-example'))]]),
  ...variants('readLiveGenerationRow', [
    ['none', (e) => e.readLiveGenerationRow({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' })],
    ['live', (e) => e.readLiveGenerationRow({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }), [[/FROM derived_generations WHERE/, [{ id: 7, generation: 2, input_pin: 'p', input_size: 3, locator: null }]],
      [/FROM derived_generation_items/, [{ item_key: 'row:1', identity_hash: 'a' }]]]],
  ]),
  ...variants('listWriteRequestRows', [
    ['default', (e) => e.listWriteRequestRows('local_cli', 'writer-1', SRC, { before: null, limit: 51, slugPrefixes: null, operations: null, slugAllowList: null })],
    ['fenced', (e) => e.listWriteRequestRows('local_cli', 'writer-1', SRC, { before: '7', limit: 3, slugPrefixes: ['notes/'], operations: ['put_page'], slugAllowList: ['notes/*'] })],
  ]),
  ...variants('insertWriteRequestGroup', [['default', (e) => e.transaction((tx: any) => tx.insertWriteRequestGroup({
    principalKind: 'local_cli', principalId: 'writer-1', operation: 'put_page', sourceId: SRC, sourceIncarnation: JOURNAL_REQUEST, worktreeId: null,
    topologyGeneration: null, authority: { scopes: ['write'] }, admitterVersion: 'test', admitterHostId: null, counterKeys: JOURNAL_KEYS,
    items: [{ requestId: JOURNAL_REQUEST, pageId: null, slug: SLUG, digest: 'd'.repeat(64), intent: { kind: 'put_page' }, intentBytes: 100,
      terminalReservation: 4096, clientRequestId: null }],
  }))]]),
  ...variants('listTopologyRecoveries', [['default', (e) => e.listTopologyRecoveries(JOURNAL_REQUEST, null, 16)], ['after', (e) => e.listTopologyRecoveries(JOURNAL_REQUEST, JOURNAL_REQUEST, 16)]]),
  ...variants('cancelWriteRow', [['default', (e) => e.transaction((tx: any) => tx.cancelWriteRow({
    id: JOURNAL_REQUEST, state: 'cancelled', outcome: {}, errorCode: 'cancelled', errorMessage: 'Cancelled before publication.',
    consumerVersion: 'test', consumerHostId: null, errorDetail: null, resultBytes: 10, counterKeys: JOURNAL_KEYS, intentBytes: 100,
    retainedBytes: 110, terminalReservation: 4096, probePurges: false, expectState: 'queued', expectExecutionToken: null,
  }))]]),
  ...variants('insertWithdrawalEffects', [['default', (e) => e.transaction((tx: any) => tx.insertWithdrawalEffects({ requestId: JOURNAL_REQUEST,
    sourceId: SRC, targets: [{ slug: SLUG, page_id: 1, revision: JOURNAL_REQUEST }] }))]]),
  ...variants('readTopologyChangeDigest', [['default', (e) => e.readTopologyChangeDigest(JOURNAL_REQUEST, 'default')]]),
  ...variants('expireStaleWriteClaims', ([false, true] as const).map((direct) => [direct ? 'direct' : 'default',
    (e: any) => e.expireStaleWriteClaims({ hostId: JOURNAL_REQUEST, charge: true, deadOwners: [] }, { direct })])),
  ...variants('hasClaimableWrite', ([null, true] as const).map((priority) => [priority === null ? 'default' : 'priority',
    (e: any) => e.hasClaimableWrite(JOURNAL_REQUEST, [], { priority })])),
  ...variants('selectClaimableWrite', ([[null, false], [true, false], [false, true]] as const).map(([priority, holder]) => [
    `${priority === null ? 'default' : priority ? 'priority' : 'fifo'}${holder ? '-holder' : ''}`,
    (e: any) => e.transaction((tx: any) => tx.selectClaimableWrite({ hostId: JOURNAL_REQUEST, excludeRoots: [], fifoRoots: [], laneRoots: [], nonce: 'n', syncSeen: {},
      priority, leaseHolder: holder ? { lockPrefix: 'gbrain-sync:', pid: 1, host: 'h' } : null }))])),
  ...variants('selectClaimableLaneHead', ([null, true, false] as const).map((priority) => [priority === null ? 'default' : priority ? 'priority' : 'fifo',
    (e: any) => e.transaction((tx: any) => tx.selectClaimableLaneHead({ hostId: JOURNAL_REQUEST, worktreeId: JOURNAL_REQUEST, run: 'run', seenSequence: null, nonce: 'n', priority }))])),
  ...variants('stampLaneHeadClaim', [['default', (e) => e.transaction((tx: any) => tx.stampLaneHeadClaim({ id: JOURNAL_REQUEST, token: JOURNAL_REQUEST, leaseMs: 60_000, phaseJson: '{}' }))]]),
  ...variants('reclaimReleasedWrite', [['default', (e) => e.reclaimReleasedWrite({ id: JOURNAL_REQUEST, token: JOURNAL_REQUEST, leaseMs: 60_000, phaseJson: '{}' })]]),
  ...variants('chargeTransientInterruption', [['default', (e) => e.chargeTransientInterruption({ id: JOURNAL_REQUEST, token: JOURNAL_REQUEST, baseMs: 1000, maxMs: 15000 })]]),
  ...variants('readTopologyChange', [['default', (e) => e.readTopologyChange(JOURNAL_REQUEST, JOURNAL_REQUEST)]]),
  ...variants('insertTopologyChange', [['default', (e) => e.transaction((tx: any) => tx.insertTopologyChange({
    principalId: JOURNAL_REQUEST, requestId: JOURNAL_REQUEST, digest: 'd'.repeat(64), operation: 'remove', sourceId: SRC,
    sourceIncarnation: JOURNAL_REQUEST, worktreeIds: [], state: 'recovering', recovery: { step: 1 }, recoveryBytes: 12,
    intentBytes: 34, terminalBytes: 4096, outcome: null,
  }))]]),
  ...variants('claimHousekeepingTurn', ([false, true] as const).map((direct) => [direct ? 'direct' : 'default',
    (e: any) => e.claimHousekeepingTurn({ op: 'parity-housekeeping', hostId: JOURNAL_REQUEST, intervalMs: 60_000, leaseMs: 3_600_000,
      consumerKinds: ['serve', 'sync'], consumerLiveMs: 30_000 }, { direct })])),
  ...variants('completeHousekeepingTurn', [['default', (e) => e.completeHousekeepingTurn({ op: 'parity-housekeeping', hostId: JOURNAL_REQUEST })]]),
  ...variants('readReceiptBudget', [['default', (e) => e.readReceiptBudget('persistence.receipt_retention_days', 30)]]),
  ...variants('listCompactableReceipts', [['default', (e) => e.listCompactableReceipts(30)]]),
  ...variants('listOverdueHeldWrites', [['refresh', (e) => e.listOverdueHeldWrites(JOURNAL_REQUEST, 60_000, 'refresh')], ['import', (e) => e.listOverdueHeldWrites(JOURNAL_REQUEST, 60_000, 'import')]]),
  ...variants('listOwnerRecoveryHeads', [['default', (e) => e.listOwnerRecoveryHeads(JOURNAL_REQUEST, [])], ['excluded', (e) => e.listOwnerRecoveryHeads(JOURNAL_REQUEST, [JOURNAL_REQUEST])]]),
  ...variants('listSourceLastCommits', [['default', (e) => e.listSourceLastCommits(['default'])], ['none', (e) => e.listSourceLastCommits([])]]),
  ...variants('stampEffectClaim', [['default', (e) => e.transaction((tx: any) => tx.stampEffectClaim({ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1', ownerJson: '{}' }))]]),
  ...variants('probeIdleWork', [['default', (e) => e.probeIdleWork({ hostId: 'f0000000-0000-4000-8000-0000000000e2', excludedRoots: [], publishing: false, retryingTopologies: [], laneRoots: [], cursor: { after: { source_incarnation: JOURNAL_REQUEST, slug: '' }, highWater: null }, abandonedBefore: '2026-11-19T00:00:00.000Z', foregroundPriority: true })]]),
];
