import * as segmentedReads from './segmented-reads.ts';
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
import * as linkEvidence from './link-evidence.ts';
import * as trustFence from './trust-fence.ts';
import * as quotedTakes from './quoted-takes.ts';
import * as pageSpend from './page-spend.ts';
import * as wakeReads from './wake-reads.ts';
import * as dreamConfig from './dream-config.ts';
import * as timelineRepairReads from './timeline-repair-reads.ts';
import * as oauthClientReads from './oauth-client-reads.ts';
import * as jobsAccessTokens from './jobs-access-tokens.ts';
import * as c1Privacy from './c1-privacy.ts';
import * as c1Count from './c1-count.ts';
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
import * as cliEntities from './cli-entities.ts';
import * as importMembers from './import-members.ts';
import * as jobs from './jobs.ts';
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
import * as relationalReads from './relational-reads.ts';
import * as segmentedImport from './segmented-import.ts';
import * as retrievalCoverage from './retrieval-coverage.ts';
import * as purgeReceipt from './purge-receipt.ts';
import * as cliReadsExport from './cli-reads-export.ts';
import * as writeGuards from './write-guards.ts';
import * as fileClaims from './file-claims.ts';
import * as pageMutationReads from './page-mutation-reads.ts';
import * as mentionPass from './mention-pass.ts';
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

/** Schema is created when the store opens (rust/README.md, `brain.open`), so initSchema only records that setup has run on this handle (readFreshContentDatabase). */
const initSchema: StoreMember<[], void> = async (brain) => markSchemaInitialised(brain);

const BASE_STORE_MEMBERS = {
  ...segmentedReads,
  ...catalogHoldTriple,
  initSchema,
  ...config, ...sources, ...tags, ...versions, ...chunks, ...search, ...links, ...graph, ...timeline,
  getPage: pages.getPage, readPageSnapshot: pages.readPageSnapshot, putPage: pages.putPage, deletePage: pages.deletePage,
  softDeletePage: pages.softDeletePage, restorePage: pages.restorePage, listPages: pages.listPages, resolveSlugs: pages.resolveSlugs,
  // Planned families: a member is served once its family file exports it.
  ...pageOps, ...extraction, ...aliases, ...aliasFanoutReads, ...pageBody, ...facts, ...ontology, ...takes, ...contradictions, ...dream,
  ...evalCapture, ...codeEdges, ...salience, ...stats, ...c1Count, ...rawFiles, ...linkQueries, ...timelineQueries, ...keyword,
  ...chunkQueries, ...vectors, ...embeddings, ...embeddingCatalog, ...contentSetup, ...transactions, ...relations,
  // The field usage sample read of schema detect --fields (rust/docs/store/field-usage.md).
  ...fieldUsage,
  // The decide proposal lanes and decide store (rust/docs/store/decide-proposals.md), and the open loops (rust/docs/store/facts.md).
  ...decideProposals, ...decideStore, ...openLoops, ...opCheckpoint,
  // Typed reads that CLI paths ran through executeRaw (docs/research/rust-cli-executeraw-map.md).
  ...cliReadsSearchPages,
  // Queue health reads (rust/crates/gbrain-store/src/jobs/health.rs).
  ...jobsHealth,
  // Import-path members: source and resolver reads, persistence identity and mode, cycle locks, the seal read.
  ...fileClaims, ...pageMutationReads, ...mentionPass, ...notifier,
  ...cliSources, ...cliReadsImport, ...cliEntities, ...importMembers, ...jobs, ...persistenceIdentity, ...persistence, ...writerAdmin,
  // Access reads the store answers (rust/docs/store/access-members.md).
  ...poolPairs, ...originPurgeReads, ...tokenGrantWrites, ...tokenLockTouch, ...tokenLiveGrants, ...accessPolicyMutations, ...accessPolicyRevisions, ...accessPolicyState, ...accessPolicyReads, ...accessSetupReads, ...linkEvidence, ...trustFence, ...quotedTakes, ...pageSpend, ...wakeReads, ...dreamConfig, ...timelineRepairReads, ...oauthClientReads, ...oauthCodes, ...jobsAccessTokens, ...c1Privacy, ...lexicalReads, ...repairPlanScans, ...handoverReads, ...sourceArchive, ...factsTrust, ...pagePurgeSweep, ...pagePurge, ...retentionPurge, ...pagePurgeHolds, ...ontologyRepair, ...doctorAcc, ...telemetry, ...retrievalFeedback, ...pageVisibility, ...access, ...housekeeping, ...persistenceAdmission, ...gitDurability, ...topologyStoreMembers, ...managedSyncStore, ...syncHoldStore, ...effectWorker, ...noopSettle, ...gitHolds, ...takesReads, ...writeMisc, ...trustWithdrawals, ...memoryMutationReads, ...listReads, ...writeContext, ...factsRemember, ...cliReadsOps, ...relationalReads, ...segmentedImport, ...retrievalCoverage, ...purgeReceipt, ...cliReadsExport, ...writeGuards, ...factsCycle, ...fenceHolds, ...syncRunReads, ...factsWritePath, ...pagePurgeScrubs, ...doctorPersistence, ...checkpointValidation, ...derivedGenerations, ...ownerScans, ...beliefPurge, ...beliefLedger, ...pagePurgeJournal, ...purgePlanReads, writerReleaseStore, ...groupPublishStore, ...persistenceUpkeep, ...beliefPurgeLedger, ...factsPurge, ...fenceCensus, ...doctorCheckpoints, ...fenceRepairRecords,
} as const satisfies { [K in keyof BrainEngine]?: (brain: never, ...args: never[]) => Promise<unknown> };

import * as peoplePromotions from './people-promotions.ts';
export const STORE_MEMBERS = Object.assign(BASE_STORE_MEMBERS, peoplePromotions);
export type ServedMember = keyof typeof STORE_MEMBERS;
