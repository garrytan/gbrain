import * as retrievalState from './retrieval-state.ts';
import * as segmentedReads from './segmented-reads.ts';
import * as factsTrustReads from './facts-trust-reads.ts';
import * as repairApplies from './repair-applies.ts';
import * as part7Facts from './part7-facts.ts';
import * as chronicleReads from './chronicle-reads.ts';
import * as chronicleLedger from './chronicle-ledger.ts';
import * as track2Repair from './track2-repair.ts';
import * as part7b71a from './part7b-71a.ts';
import * as part7b71b from './part7b-71b.ts';
import * as part7b72 from './part7b-72.ts';
import * as part7b7375 from './part7b-7375.ts';
import * as part7b74 from './part7b-74.ts';
import * as part7b76 from './part7b-76.ts';
import * as part883 from './part8-83.ts';
import * as part56carried83 from './part56-carried-83.ts';
import * as part887 from './part8-87.ts';
import * as part56carried87 from './part56-carried-87.ts';
import * as part886 from './part8-86.ts';
import * as part884 from './part8-84.ts';
import * as part56carried84 from './part56-carried-84.ts';
import * as catalogHoldTriple from './catalog-hold-triple.ts';
import * as poolPairs from './pool-pairs.ts';
import * as originPurgeReads from './origin-purge-reads.ts';
import * as tokenGrantWrites from './token-grant-writes.ts';
import * as tokenLockTouch from './token-lock-touch.ts';
import * as tokenLiveGrants from './token-live-grants.ts';
import * as accessPolicyMutations from './access-policy-mutations.ts';
import * as accessPolicyRevisions from './access-policy-revisions.ts';
import * as accessPolicyState from './access-policy-state.ts';
import * as accessPolicyReads from './access-policy-reads.ts';
import * as accessSetupReads from './access-setup-reads.ts';
import * as accessIdentity from './access-identity.ts';
import * as linkEvidence from './link-evidence.ts';
import * as trustFence from './trust-fence.ts';
import * as quotedTakes from './quoted-takes.ts';
import * as pageSpend from './page-spend.ts';
import * as wakeReads from './wake-reads.ts';
import * as dreamConfig from './dream-config.ts';
import * as dreamCycle from './dream-cycle.ts';
import * as timelineRepairReads from './timeline-repair-reads.ts';
import * as c1CarryReads from './c1-carry-reads.ts';
import * as c1CarryReads2 from './c1-carry-reads2.ts';
import * as pageEmbeddingBudget from './page-embedding-budget.ts';
import * as c1CarryJournal from './c1-carry-journal.ts';
import * as writerStatus from './writer-status.ts';
import * as c1Journal from './c1-journal.ts';
import * as withdrawalDiscovery from './withdrawal-discovery.ts';
import * as withdrawalPages from './withdrawal-pages.ts';
import * as c1CarryPurge from './c1-carry-purge.ts';
import * as c1CarryTrust from './c1-carry-trust.ts';
import * as c1CarrySources from './c1-carry-sources.ts';
import * as c1CarrySyncAnchor from './c1-carry-sync-anchor.ts';
import * as c1CarryDedupe from './c1-carry-dedupe.ts';
import * as oauthClientReads from './oauth-client-reads.ts';
import * as jobsAccessTokens from './jobs-access-tokens.ts';
import * as c1Privacy from './c1-privacy.ts';
import * as c1Count from './c1-count.ts';
import * as c1FenceRowTrust from './c1-fence-row-trust.ts';
import * as c1EntityCardRows from './c1-entity-card-rows.ts';
import * as c1EntityCardReads from './c1-entity-card-reads.ts';
import * as c1NameVariants from './c1-name-variants.ts';
import * as c1MentionCoverage from './c1-mention-coverage.ts';
import * as sweepReads from './sweep-reads.ts';
import * as largePage from './large-page.ts';
import * as oauthCodes from './oauth-codes.ts';
import * as lexicalReads from './lexical-reads.ts';
import * as repairPlanScans from './repair-plan-scans.ts';
import * as handoverReads from './handover-reads.ts';
import * as sourceArchive from './source-archive.ts';
import * as factsTrust from './facts-trust.ts';
import * as pagePurgeSweep from './page-purge-sweep.ts';
import * as pagePurge from './page-purge.ts';
import * as retentionPurge from './retention-purge.ts';
import * as pagePurgeHolds from './page-purge-holds.ts';
import * as ontologyRepair from './ontology-repair.ts';
import * as doctorAcc from './doctor-acc.ts';
import * as telemetry from './telemetry.ts';
import * as retrievalFeedback from './retrieval-feedback.ts';
import * as pageVisibility from './page-visibility.ts';
/**
 * The BrainEngine members the Rust engine serves from its store, keyed by member name. `RustEngine` installs each on its
 * prototype (rust-engine.ts); a member in `RUST_ENGINE_MEMBERS` that is not here refuses with `engine_capability_missing`.
 */
import * as opCheckpoint from './op-checkpoint.ts';
import type { BrainEngine } from '../../engine.ts';
import { markSchemaInitialised, type StoreMember } from './common.ts';
import * as chunks from './chunks.ts';
import * as config from './config.ts';
import * as graph from './graph.ts';
import * as links from './links.ts';
import * as pages from './pages.ts';
import * as search from './search.ts';
import * as sources from './sources.ts';
import * as tags from './tags.ts';
import * as timeline from './timeline.ts';
import * as versions from './versions.ts';
// One module per planned family (docs/designs/RUST_ENGINE_INTERFACES.md), each listed once so building one edits
// only its own file.
import * as pageOps from './page-ops.ts';
import * as extraction from './extraction.ts';
import * as aliases from './aliases.ts';
import * as aliasFanoutReads from './alias-fanout-reads.ts';
import * as pageBody from './page-body.ts';
import * as facts from './facts.ts';
import * as ontology from './ontology.ts';
import * as takes from './takes.ts';
import * as contradictions from './contradictions.ts';
import * as dream from './dream.ts';
import * as evalCapture from './eval-capture.ts';
import * as codeEdges from './code-edges.ts';
import * as salience from './salience.ts';
import * as stats from './stats.ts';
import * as rawFiles from './raw-files.ts';
import * as linkQueries from './link-queries.ts';
import * as wantedLinks from './wanted-links.ts';
import * as timelineQueries from './timeline-queries.ts';
import * as keyword from './keyword.ts';
import * as chunkQueries from './chunk-queries.ts';
import * as vectors from './vectors.ts';
import * as embeddings from './embeddings.ts';
import * as transactions from './transactions.ts';
import * as relations from './relations.ts';
import * as cliReadsSearchPages from './cli-reads-search-pages.ts';
import * as fieldUsage from './field-usage.ts';
import * as decideProposals from './decide-proposals.ts';
import * as decideStore from './decide-store.ts';
import * as jobsHealth from './jobs-health.ts';
import * as openLoops from './open-loops.ts';
import * as cliSources from './cli-sources.ts';
import * as cliReadsImport from './cli-reads-import.ts';
import * as linkTimelineReads from './link-timeline-reads.ts';
import * as cliEntities from './cli-entities.ts';
import * as importMembers from './import-members.ts';
import * as jobs from './jobs.ts';
import * as sessionState from './session-state.ts';
import * as persistenceIdentity from './persistence-identity.ts';
import * as persistence from './persistence.ts';
import * as writerAdmin from './writer-admin.ts';
import * as access from './access.ts';
import * as housekeeping from './housekeeping.ts';
import * as persistenceAdmission from './persistence-admission.ts';
import * as gitDurability from './git-durability.ts';
import * as topologyStoreMembers from './topology-store.ts';
import * as managedSyncStore from './managed-sync-store.ts';
import * as syncHoldStore from './sync-hold-store.ts';
import * as effectWorker from './effect-worker.ts';
import * as remoteLinks from './remote-links.ts';
import * as effectRetry from './effect-retry.ts';
import * as noopSettle from './noop-settle.ts';
import * as gitHolds from './git-holds.ts';
import * as takesReads from './takes-reads.ts';
import * as writeMisc from './write-misc.ts';
import * as trustWithdrawals from './trust-withdrawals.ts';
import * as memoryMutationReads from './memory-mutation-reads.ts';
import * as listReads from './list-reads.ts';
import * as writeContext from './write-context.ts';
import * as factsRemember from './facts-remember.ts';
import * as cliReadsOps from './cli-reads-ops.ts';
import * as retrievalCoverage from './retrieval-coverage.ts';
import * as purgeReceipt from './purge-receipt.ts';
import * as cliReadsExport from './cli-reads-export.ts';
import * as writeGuards from './write-guards.ts';
import * as fileClaims from './file-claims.ts';
import * as pageMutationReads from './page-mutation-reads.ts';
import * as mentionPass from './mention-pass.ts';
import * as projectionRebuild from './projection-rebuild.ts';
import * as notifier from './notifier.ts';
import * as factsCycle from './facts-cycle.ts';
import * as fenceHolds from './fence-holds.ts';
import * as syncRunReads from './sync-run-reads.ts';
import * as factsWritePath from './facts-write-path.ts';
import * as pagePurgeScrubs from './page-purge-scrubs.ts';
import * as doctorPersistence from './doctor-persistence.ts';
import * as checkpointValidation from './checkpoint-validation.ts';
import * as derivedGenerations from './derived-generations.ts';
import * as ownerScans from './owner-scans.ts';
import * as beliefPurge from './belief-purge.ts';
import * as beliefLedger from './belief-ledger.ts';
import * as pagePurgeJournal from './page-purge-journal.ts';
import * as purgePlanReads from './purge-plan.ts';
import { writerReleaseStore } from './writer-release.ts';
import * as groupPublishStore from './group-publish-store.ts';
import * as persistenceUpkeep from './persistence-upkeep.ts';
import * as beliefPurgeLedger from './belief-purge-ledger.ts';
import * as factsPurge from './facts-purge.ts';
import * as fenceCensus from './fence-census.ts';
import * as fenceRepairRecords from './fence-repair-records.ts';
import * as doctorCheckpoints from './doctor-checkpoints.ts';
import * as embeddingCatalog from './embedding-catalog.ts';
import * as contentSetup from './content-setup.ts';
import * as pageExtractionState from './page-extraction-state.ts';
import * as doctorDerived from './doctor-derived.ts';
import * as doctorSearch from './doctor-search.ts';
import * as embedStaleWork from './embed-stale-work.ts';
import * as embeddingInstall from './embedding-install.ts';
import * as evalHarnessReads from './eval-harness-reads.ts';
import * as factsBackstop from './facts-backstop.ts';

/** Schema is created when the store opens (rust/README.md, `brain.open`), so initSchema only records that setup has run on this handle (readFreshContentDatabase). */
const initSchema: StoreMember<[], void> = async (brain) => markSchemaInitialised(brain);

const BASE_STORE_MEMBERS = {
  ...part7Facts,
  ...chronicleReads,
  ...chronicleLedger,
  ...track2Repair,
  ...part7b71a,
  ...part7b71b,
  ...part7b72,
  ...part7b7375,
  ...part7b74,
  ...part7b76,
  ...part883,
  ...part56carried83,
  ...part887,
  ...part56carried87,
  ...part886,
  ...part884,
  ...part56carried84,
  ...factsTrustReads,
  ...repairApplies,

  ...segmentedReads,
  ...catalogHoldTriple,
  initSchema,
  ...config, ...sources, ...tags, ...versions, ...chunks, ...search, ...links, ...graph, ...timeline,
  getPage: pages.getPage, readPageSnapshot: pages.readPageSnapshot, putPage: pages.putPage, deletePage: pages.deletePage,
  softDeletePage: pages.softDeletePage, restorePage: pages.restorePage, listPages: pages.listPages, resolveSlugs: pages.resolveSlugs,
  // Planned families: a member is served once its family file exports it.
  ...pageOps, ...extraction, ...pageExtractionState, ...doctorDerived, ...doctorSearch, ...aliases, ...aliasFanoutReads, ...pageBody, ...facts, ...ontology, ...takes, ...contradictions, ...dream,
  ...evalCapture, ...codeEdges, ...salience, ...stats, ...c1Count, ...c1FenceRowTrust, ...c1EntityCardRows, ...c1EntityCardReads, ...c1NameVariants, ...c1MentionCoverage, ...sweepReads, ...largePage, ...rawFiles, ...linkQueries, ...wantedLinks, ...timelineQueries, ...keyword,
  ...chunkQueries, ...vectors, ...embeddings, ...embeddingCatalog, ...embedStaleWork, ...embeddingInstall, ...evalHarnessReads, ...contentSetup, ...transactions, ...relations,
  // The field usage sample read of schema detect --fields (rust/docs/store/field-usage.md).
  ...fieldUsage,
  // The decide proposal lanes and decide store (rust/docs/store/decide-proposals.md), and the open loops (rust/docs/store/facts.md).
  ...decideProposals, ...decideStore, ...openLoops, ...opCheckpoint,
  // Typed reads that CLI paths ran through executeRaw (docs/research/rust-cli-executeraw-map.md).
  ...cliReadsSearchPages,
  // Queue health reads (rust/crates/gbrain-store/src/jobs/health.rs).
  ...jobsHealth,
  // The session cursor and checkpoint manifest of context_pack and delta (rust/docs/store/session_state.md).
  ...sessionState,
  // Import-path members: source and resolver reads, persistence identity and mode, cycle locks, the seal read.
  ...fileClaims, ...pageMutationReads, ...mentionPass, ...projectionRebuild, ...notifier,
  ...cliSources, ...cliReadsImport, ...linkTimelineReads, ...cliEntities, ...importMembers, ...jobs, ...persistenceIdentity, ...persistence, ...writerAdmin,
  // Access reads the store answers (rust/docs/store/access-members.md).
  ...retrievalState, ...poolPairs, ...originPurgeReads, ...tokenGrantWrites, ...tokenLockTouch, ...tokenLiveGrants, ...accessPolicyMutations, ...accessPolicyRevisions, ...accessPolicyState, ...accessPolicyReads, ...accessSetupReads, ...accessIdentity, ...linkEvidence, ...trustFence, ...quotedTakes, ...pageSpend, ...wakeReads, ...dreamConfig, ...dreamCycle, ...timelineRepairReads, ...oauthClientReads, ...factsBackstop, ...oauthCodes, ...jobsAccessTokens, ...c1Privacy, ...lexicalReads, ...repairPlanScans, ...handoverReads, ...sourceArchive, ...factsTrust, ...pagePurgeSweep, ...pagePurge, ...retentionPurge, ...pagePurgeHolds, ...ontologyRepair, ...doctorAcc, ...telemetry, ...retrievalFeedback, ...pageVisibility, ...access, ...housekeeping, ...persistenceAdmission, ...gitDurability, ...topologyStoreMembers, ...managedSyncStore, ...syncHoldStore, ...effectWorker, ...remoteLinks, ...effectRetry, ...noopSettle, ...gitHolds, ...takesReads, ...writeMisc, ...trustWithdrawals, ...memoryMutationReads, ...listReads, ...writeContext, ...factsRemember, ...cliReadsOps, ...retrievalCoverage, ...purgeReceipt, ...cliReadsExport, ...writeGuards, ...factsCycle, ...fenceHolds, ...syncRunReads, ...factsWritePath, ...pagePurgeScrubs, ...doctorPersistence, ...checkpointValidation, ...derivedGenerations, ...ownerScans, ...beliefPurge, ...beliefLedger, ...pagePurgeJournal, ...purgePlanReads, writerReleaseStore, ...groupPublishStore, ...persistenceUpkeep, ...beliefPurgeLedger, ...factsPurge, ...fenceCensus, ...doctorCheckpoints, ...fenceRepairRecords, ...c1CarryReads, ...c1CarryReads2, ...pageEmbeddingBudget, ...c1CarryJournal, ...writerStatus, ...c1Journal, ...withdrawalDiscovery, ...withdrawalPages, ...c1CarryPurge, ...c1CarryTrust, ...c1CarrySources, ...c1CarrySyncAnchor, ...c1CarryDedupe,
advanceSourceCommit: producer0,
recordHeldGenerationRow: producer1,
readDoctorSources: producer2,
writeManualLinkTransitions: producer3,
writeLinkRelationshipState: producer4,
listAttendedOriginSlugs: cut0,
listStaleSyncSourceIds: cut1,
lockAllSourceRows: cut2,
readSoleSourceId: cut3,
writeSourceUpstreamObservation: cut4,
listMalformedReaderPages: cut5,
listRecentReaderNarrowings: cut6,
listUnknownReaders: cut7,
listTrustClaimTargets: cut8,
countDefaultSourceFiles: cut9,
countSharedSourcePaths: callerCut1,
countAccessReaderDrift: callerCut2,
listAdoptedSkillPackSourceIds: cut10,
listCheckoutRoots: cut11,
listGuestSourceRows: cut12,
listPendingRoster: cut13,
listCatalogForeignKeys: cut14,
listCatalogRelations: catalogCut1,
readCatalogSchemaVersion: catalogCut2,
hasOAuthBoundSourceColumn: cut15,
listDanglingOAuthClients: cut16,
readSourceChunkerVersion: cut17,
setSourceChunkerVersion: cut18,
probePageTypes: cut19,
readLongPageSizes: cut20,
listPagesTitledIn: cut20b,
readLinkContextMatches: linkContextCut1,
readLinkContextOriginPages: linkContextCut2,
backfillSearchVectors: cut21,
edgeValidityCounts: cut22,
ensureFactsKeywordIndex: cut23,
linkRelationshipKeysForPages: cut24,
listPageStatusByRef: cut25,
readPageReferenceDate: cut26,
removeManualLinkTransitions: cut27,
replaceSearchVectorTriggerFunction: cut28,
staleLinkRelationshipKeys: cut29,
listPageAccessKeys: cut30,
countOffGridTakeWeights: cut31,
countZeroWeightWithTakes: cut32,
listHeldFenceTakeRows: cut33,
listTakeRowsForPage: cut34,
readTakeRowTrust: cut35,
logChatUsage: cut36,
moveTwinRelationships: cut37,
deleteVolunteerEventsOlderThan: cut38,
insertVolunteerEvents: cut39,
readVolunteerUsage: cut40,
listLinkPageMetadata: cut41,
listLinkPageMetadataForSlugs: cut42,
renameSource: renameSource6a,
readChatUsage: readChatUsage6a,
} as const satisfies { [K in keyof BrainEngine]?: (brain: never, ...args: never[]) => Promise<unknown> };

import * as peoplePromotions from './people-promotions.ts';
export const STORE_MEMBERS = Object.assign(BASE_STORE_MEMBERS, peoplePromotions);
export type ServedMember = keyof typeof STORE_MEMBERS;

import { advanceSourceCommit as producer0 } from './cli-sources-producers6a.ts';
import { recordHeldGenerationRow as producer1 } from './derived-generations.ts';
import { readDoctorSources as producer2 } from './doctor-sources-producers6a.ts';
import { writeManualLinkTransitions as producer3 } from './link-temporal-producers6a.ts';
import { writeLinkRelationshipState as producer4 } from './link-temporal-producers6a.ts';
import { listAttendedOriginSlugs as cut0 } from './part6a-cli-reads-import.ts';
import { listStaleSyncSourceIds as cut1 } from './part6a-cli-sources.ts';
import { lockAllSourceRows as cut2 } from './part6a-cli-sources.ts';
import { readSoleSourceId as cut3 } from './part6a-cli-sources.ts';
import { writeSourceUpstreamObservation as cut4 } from './part6a-cli-sources.ts';
import { listMalformedReaderPages as cut5, countAccessReaderDrift as callerCut2 } from './doctor-acc.ts';
import { listRecentReaderNarrowings as cut6 } from './doctor-acc.ts';
import { listUnknownReaders as cut7 } from './doctor-acc.ts';
import { listTrustClaimTargets as cut8 } from './doctor-facts-trust.ts';
import { countDefaultSourceFiles as cut9, countSharedSourcePaths as callerCut1 } from './doctor-sources.ts';
import { listAdoptedSkillPackSourceIds as cut10 } from './doctor-sources.ts';
import { listCheckoutRoots as cut11 } from './doctor-sources.ts';
import { listGuestSourceRows as cut12 } from './doctor-sources.ts';
import { listPendingRoster as cut13 } from './doctor-sources.ts';
import { listCatalogForeignKeys as cut14, listCatalogRelations as catalogCut1, readCatalogSchemaVersion as catalogCut2 } from './graduation-catalog.ts';
import { hasOAuthBoundSourceColumn as cut15 } from './graduation-drain.ts';
import { listDanglingOAuthClients as cut16 } from './graduation-drain.ts';
import { readSourceChunkerVersion as cut17 } from './part6a-import-members.ts';
import { setSourceChunkerVersion as cut18 } from './part6a-import-members.ts';
import { probePageTypes as cut19 } from './part6a-link-queries.ts';
import { readLongPageSizes as cut20 } from './part6a-link-queries.ts';
import { listPagesTitledIn as cut20b } from './part6a-link-queries.ts';
import { readLinkContextMatches as linkContextCut1, readLinkContextOriginPages as linkContextCut2 } from './link-context-reads.ts';
import { backfillSearchVectors as cut21 } from './link-temporal.ts';
import { edgeValidityCounts as cut22 } from './link-temporal.ts';
import { ensureFactsKeywordIndex as cut23 } from './link-temporal.ts';
import { linkRelationshipKeysForPages as cut24 } from './link-temporal.ts';
import { listPageStatusByRef as cut25 } from './link-temporal.ts';
import { readPageReferenceDate as cut26 } from './link-temporal.ts';
import { removeManualLinkTransitions as cut27 } from './link-temporal.ts';
import { replaceSearchVectorTriggerFunction as cut28 } from './link-temporal.ts';
import { staleLinkRelationshipKeys as cut29 } from './link-temporal.ts';
import { listPageAccessKeys as cut30 } from './repair-applies.ts';
import { countOffGridTakeWeights as cut31 } from './takes-reads.ts';
import { countZeroWeightWithTakes as cut32 } from './takes-reads.ts';
import { listHeldFenceTakeRows as cut33 } from './takes-reads.ts';
import { listTakeRowsForPage as cut34 } from './takes-reads.ts';
import { readTakeRowTrust as cut35 } from './takes-reads.ts';
import { logChatUsage as cut36 } from './telemetry.ts';
import { moveTwinRelationships as cut37 } from './twin-merge.ts';
import { deleteVolunteerEventsOlderThan as cut38 } from './volunteer-events.ts';
import { insertVolunteerEvents as cut39 } from './volunteer-events.ts';
import { readVolunteerUsage as cut40 } from './volunteer-events.ts';
import { listLinkPageMetadata as cut41 } from './part6a-cli-reads-import.ts';
import { listLinkPageMetadataForSlugs as cut42 } from './part6a-cli-reads-import.ts';

import { renameSource as renameSource6a } from './cli-sources-producers6a.ts';

import { readChatUsage as readChatUsage6a } from './telemetry.ts';
