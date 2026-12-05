/**
 * The BrainEngine members the Rust engine serves from its store, keyed by member name. `RustEngine` installs each on its
 * prototype (rust-engine.ts); a member in `RUST_ENGINE_MEMBERS` that is not here refuses with `engine_capability_missing`.
 */
import type { BrainEngine } from '../../engine.ts';
import * as mentionPass from './mention-pass.ts';
import * as guestSources from './guest-sources.ts';
import * as guestNotes from './guest-notes.ts';
import * as chunks from './chunks.ts';
import * as config from './config.ts';
import * as graph from './graph.ts';
import * as links from './links.ts';
import * as pages from './pages.ts';
import * as search from './search.ts';
import * as tags from './tags.ts';
import * as timeline from './timeline.ts';
// One module per planned family (docs/designs/RUST_ENGINE_INTERFACES.md), each listed once so building one edits
// only its own file.
import * as pageOps from './page-ops.ts';
import * as budgetLedger from './budget-ledger.ts';
import * as secretStore from './secret-store.ts';
import * as aliases from './aliases.ts';
import * as pageBody from './page-body.ts';
import * as pageViewDigests from './page-view-digests.ts';
import * as segmentedWrites from './segmented-writes.ts';
import * as pageSpend from './page-spend.ts';
import * as facts from './facts.ts';
import * as dream from './dream.ts';
import * as sessionState from './session-state.ts';
import * as codeEdges from './code-edges.ts';
import * as salience from './salience.ts';
import * as stats from './stats.ts';
import * as linkQueries from './link-queries.ts';
import * as timelineQueries from './timeline-queries.ts';
import * as lostFenceReads from './lost-fence-reads.ts';
import * as fenceProjection from './fence-projection.ts';
import * as chunkQueries from './chunk-queries.ts';
import * as embedStaleWork from './embed-stale-work.ts';
import * as transactions from './transactions.ts';
import * as relations from './relations.ts';
import * as trustWithdrawals from './trust-withdrawals.ts';
import * as openLoops from './open-loops.ts';
import * as loopMutes from './loop-mutes.ts';
import * as contentSetup from './content-setup.ts';
import * as dreamConfig from './dream-config.ts';
import * as dreamCycle from './dream-cycle.ts';
import * as tailReads from './tail-reads.ts';
import * as factsHeld from './facts-held.ts';
import * as factsRest from './facts-rest.ts';
import * as factsHoldingPurges from './facts-holding-purges.ts';
import * as listReads from './list-reads.ts';
import * as cliReadsOps from './cli-reads-ops.ts';
import * as cliReadsSearchPages from './cli-reads-search-pages.ts';
import * as wantedLinks from './wanted-links.ts';
import * as persistence from './persistence.ts';
import * as cliEntities from './cli-entities.ts';
import * as adminReads from './admin-reads.ts';
import * as reflexReads from './reflex-reads.ts';
import * as briefReads from './brief-reads.ts';
import * as factsDoctor from './facts-doctor.ts';
import * as fenceHolds from './fence-holds.ts';
import * as factsCycle from './facts-cycle.ts';
import * as factsCycleFence from './facts-cycle-fence.ts';
import * as factsPhantom from './facts-phantom.ts';
import * as factsPurge from './facts-purge.ts';
import * as factsPurgeJournal from './facts-purge-journal.ts';
import * as factsConversation from './facts-conversation.ts';
import * as factsPurgeProbe from './facts-purge-probe.ts';
import * as factsPurgeReceipt from './facts-purge-receipt.ts';
import * as factsPurgeTx from './facts-purge-tx.ts';
import * as purgePlan from './purge-plan.ts';
import * as purgeEffects from './purge-effects.ts';
import * as beliefPurge from './belief-purge.ts';
import * as beliefPurgeLedger from './belief-purge-ledger.ts';
import * as visibilityScans from './visibility-scans.ts';
import * as factsTrust from './facts-trust.ts';
import * as factsRecall from './facts-recall.ts';
import * as factsQuoted from './facts-quoted.ts';
import * as schemaDetect from './schema-detect.ts';
import * as accessReadLog from './access-read-log.ts';
import * as handoverReads from './handover-reads.ts';
import * as factsWritePath from './facts-write-path.ts';
import * as chronicleEvents from './chronicle-events.ts';
import * as chronicleReads from './chronicle-reads.ts';
import * as factsTrustReads from './facts-trust-reads.ts';
import * as factsProvenance from './facts-provenance.ts';
import * as trustTierReads from './trust-tier-reads.ts';
import * as checkpointValidation from './checkpoint-validation.ts';
import * as pagePurge from './page-purge.ts';
import * as pagePurgeHolds from './page-purge-holds.ts';
import * as retentionPurge from './retention-purge.ts';
import * as pagePurgeJournal from './page-purge-journal.ts';
import * as pagePurgeScrubs from './page-purge-scrubs.ts';
import * as purgeReceipt from './purge-receipt.ts';
import * as pagePurgeSweep from './page-purge-sweep.ts';
import * as jobs from './jobs.ts';
import * as housekeeping from './housekeeping.ts';
import * as notifier from './notifier.ts';
import * as effectScans from './effect-scans.ts';
import * as ownerScans from './owner-scans.ts';
import * as effectWorker from './effect-worker.ts';
import * as noopSettle from './noop-settle.ts';
import * as pageEmbeddingBudget from './page-embedding-budget.ts';
import * as persistenceIdentity from './persistence-identity.ts';
import * as writeMisc from './write-misc.ts';
import * as chronicleLedger from './chronicle-ledger.ts';
import * as pageMutationReads from './page-mutation-reads.ts';
import * as writerAdmin from './writer-admin.ts';
import * as writerRelease from './writer-release.ts';
import * as publicationJournal from './publication-journal.ts';
import * as persistenceUpkeep from './persistence-upkeep.ts';
import * as gitDurability from './git-durability.ts';
import * as manualLinks from './manual-links.ts';
import * as writerStatus from './writer-status.ts';
import * as collateStoreReads from './collate-store-reads.ts';
import * as writeAttribution from './write-attribution.ts';
import * as opCheckpoint from './op-checkpoint.ts';
import * as accessPolicy from './access-policy.ts';
import * as accessSetup from './access-setup.ts';
import * as linkTemporal from './link-temporal.ts';
import * as aliasFanoutReads from './alias-fanout-reads.ts';
import * as entityIdentities from './entity-identities.ts';
import * as writeGuards from './write-guards.ts';
import * as ownerOnlyMarks from './owner-only-marks.ts';
import * as pageVisibility from './page-visibility.ts';
import * as largePage from './large-page.ts';
import * as trustFence from './trust-fence.ts';
import * as factRelinkAttempts from './fact-relink-attempts.ts';
import * as factRelinkWrites from './fact-relink-writes.ts';
import * as connectGate from './connect-gate.ts';
import * as telemetry from './telemetry.ts';
// Group C: decide proposals and review proposals (rust/docs/store/decide-proposals.md).
import * as decideProposals from './decide-proposals.ts';
import * as fieldUsage from './field-usage.ts';
import * as decideStore from './decide-store.ts';
import * as engineMigration from './engine-migration.ts';
// The store creates its tables when it opens; initSchema seeds the embedding config rows PGLite's schema text seeds.
import { initSchema } from './init-schema.ts';
import * as accessGrants from './access-grants.ts';
import * as accessMembers from './access-members.ts';
import * as doctorDerived from './doctor-derived.ts';
import * as doctorPersistence from './doctor-persistence.ts';
import * as doctorPages from './doctor-pages.ts';
import * as doctorTallies from './doctor-tallies.ts';
import * as doctorSearch from './doctor-search.ts';
import * as doctorAcc from './doctor-acc.ts';
import * as doctorJoin from './doctor-join.ts';
import * as doctorCheckpoints from './doctor-checkpoints.ts';
import * as doctorTerminal from './doctor-terminal.ts';
import * as doctorBrain from './doctor-brain.ts';
import * as doctorSync from './doctor-sync.ts';
import * as doctorFactsTrust from './doctor-facts-trust.ts';
import * as fenceCensus from './fence-census.ts';
import * as doctorSources from './doctor-sources.ts';
import * as sweepReads from './sweep-reads.ts';
import * as cliReadsExport from './cli-reads-export.ts';
import * as cycleReads from './cycle-reads.ts';
import * as aliasOrphans from './alias-orphans.ts';
import * as synopsisTier from './synopsis-tier.ts';
import * as remoteLinks from './remote-links.ts';
import * as factsBackstop from './facts-backstop.ts';
import * as volunteerEvents from './volunteer-events.ts';
import * as access from './access.ts';
import * as sources from './sources.ts';
import * as versions from './versions.ts';
import * as extraction from './extraction.ts';
import * as ontology from './ontology.ts';
import * as takes from './takes.ts';
import * as contradictions from './contradictions.ts';
import * as evalCapture from './eval-capture.ts';
import * as rawFiles from './raw-files.ts';
import * as keyword from './keyword.ts';
import * as vectors from './vectors.ts';
import * as embeddings from './embeddings.ts';
import * as cliSources from './cli-sources.ts';
import * as cliReadsImport from './cli-reads-import.ts';
import * as importMembers from './import-members.ts';

const { readBrainMode: _brainModeHelper, ...writerReleaseMembers } = writerRelease;

export const STORE_MEMBERS = {
  // The mention pass and the gazetteer, extract snapshot and explain reads (rust/docs/store/mention-state.md).
  ...mentionPass,
  ...guestSources,
  ...guestNotes,
  initSchema,
  ...config, ...sources, ...tags, ...versions, ...chunks, ...search, ...links, ...graph, ...timeline,
  getPage: pages.getPage, readPageSnapshot: pages.readPageSnapshot, putPage: pages.putPage, deletePage: pages.deletePage,
  softDeletePage: pages.softDeletePage, restorePage: pages.restorePage, listPages: pages.listPages, resolveSlugs: pages.resolveSlugs,
  // Planned families: a member is served once its family file exports it.
  ...pageOps, ...budgetLedger, ...secretStore, ...extraction, ...aliases, ...pageBody, ...segmentedWrites, ...pageSpend, ...pageViewDigests, ...facts, ...ontology, ...takes, ...contradictions, ...dream,
  ...evalCapture, ...codeEdges, ...salience, ...stats, ...rawFiles, ...linkQueries, ...timelineQueries, ...keyword,
  ...chunkQueries, ...vectors, ...embeddings, ...embedStaleWork, ...transactions, ...relations, ...wantedLinks, ...trustWithdrawals, ...openLoops, ...loopMutes,
  // The minion queue and its cycle locks (rust/crates/gbrain-store/src/jobs.rs).
  ...jobs,
  // Typed reads that replace raw SQL in CLI paths (rust/crates/gbrain-store/src/cli_reads/).
  // Content-root setup of gbrain init (rust/docs/store/content-setup.md).
  ...contentSetup,
  ...cliSources, ...dreamConfig, ...dreamCycle, ...tailReads, ...factsHeld, ...factsRest, ...factsHoldingPurges,
  // Typed reads that CLI paths ran through executeRaw (docs/research/rust-cli-executeraw-map.md).
  ...cliReadsImport, ...cliReadsOps, ...cliReadsSearchPages, ...sweepReads,
  // The reads gbrain export makes (rust/docs/store/cli-reads-export.md).
  ...cliReadsExport,
  ...cliEntities, ...adminReads, ...reflexReads, ...briefReads,
  // Group 5 facts statements (docs/research/rust-cli-contract-map.md).
  ...factsDoctor, ...fenceHolds, ...factsCycle, ...factsPurge, ...purgePlan, ...purgeEffects, ...beliefPurge, ...beliefPurgeLedger, ...lostFenceReads, ...factsTrust, ...factsTrustReads, ...factRelinkAttempts, ...factsRecall, ...factsWritePath, ...factsProvenance, ...factsQuoted,
  ...factRelinkWrites,
  ...factsCycleFence, ...factsPhantom, ...factsPurgeReceipt, ...factsPurgeTx, ...factsPurgeJournal, ...factsPurgeProbe, ...factsConversation,
  // The `gbrain schema detect` page-shape reads (rust/docs/store/schema_detect.md).
  ...schemaDetect,
  // The access read log (rust/docs/store/telemetry.md, "Access read log").
  ...accessReadLog,
  // The member handover preview and --status reads (rust/docs/store/handover-reads.md).
  ...handoverReads,
  // The Life Chronicle event statements (rust/crates/gbrain-store/src/generations/chronicle_events.rs).
  ...chronicleEvents, ...chronicleReads,
  // Typed reads of stamped trust tiers (rust/docs/store/trust.md, "Tier reads").
  ...trustTierReads, ...cycleReads,
  ...checkpointValidation,
  // The reads and tombstone edits of a page purge (rust/docs/store/facts.md).
  ...pagePurge,
  // The deletes and reads of a page purge's sweep, its segment storage and its slug stores (rust/docs/store/facts.md).
  ...pagePurgeSweep,
  // The journal statements of a page purge's sweep and intent redaction (rust/docs/store/persistence.md).
  ...pagePurgeJournal,
  ...pagePurgeScrubs,
  // The reads a page purge's receipt and verification make on the brain's own tables (rust/docs/store/pages.md).
  ...purgeReceipt,
  // The parks and owed-purge records of a derived-origin purge (rust/docs/store/label_door.md).
  ...pagePurgeHolds,
  ...retentionPurge,
  // The persistence brain identity the store already keeps (rust/docs/store/journal.md).
  ...persistenceIdentity,
  // Search telemetry (rust/docs/store/telemetry.md).
  ...telemetry,
  // Link temporal state, reindex-search-vector's steps and the embedding-held coverage count (rust/docs/store/link_temporal.md).
  ...linkTemporal,
  // Alias fan-out reads (rust/docs/store/alias_fanout_reads.md).
  ...aliasFanoutReads,
  ...entityIdentities,
  ...persistence, ...housekeeping, ...effectScans, ...ownerScans, ...effectWorker, ...noopSettle,
  // The commit notifier's host lease and host source list (rust/docs/store/persistence.md, "Commit notifier").
  ...notifier,
  // The page embedding ledger on the paid path (rust/docs/store/embeddings.md).
  ...pageEmbeddingBudget,
  ...writeMisc,
  // The write-time chronicle ledger decision (rust/docs/store/chronicle-ledger.md).
  ...chronicleLedger,
  // The reads a page write makes before admission (rust/docs/store/page-mutation-reads.md).
  ...pageMutationReads,
  // Writer administration: the reviewed state digest, the operator lock, transfer prepare and cancel (same section).
  ...writerAdmin,
  // Writer activation, deactivation and the pre-activation release over the stored brain mode (same doc, "Writer release").
  // `readBrainMode` is the module's shared brain-mode read for other members, not a BrainEngine member, so it is not served.
  ...writerReleaseMembers,
  // A bound publication's request-row reads and writes around its files (same doc, "Publication journal").
  ...publicationJournal,
  // The write journal's upkeep statements (rust/docs/store/persistence.md, "Upkeep").
  ...persistenceUpkeep,
  ...gitDurability,
  ...manualLinks,
  ...writerStatus,
  // Reads callers once ran through executeRaw: feedback, pins, credentials (rust/docs/store).
  ...collateStoreReads,
  // get_write_attribution's receipt and name reads (rust/docs/store/write_attribution.md).
  ...writeAttribution,
  ...opCheckpoint,
  ...aliasOrphans,
  // The folder-rule policy members access/policy.ts runs (rust/docs/store/access_rules.md).
  ...accessPolicy,
  // The access setup and policy-store members outside access/policy.ts (rust/docs/store/access_rules.md).
  ...accessSetup,
  // The page write guards a page write runs around the page row (rust/docs/store/write-guards.md).
  ...writeGuards, ...trustFence,
  // The page visibility guards a remote page write runs (rust/docs/store/page-visibility.md).
  ...pageVisibility,
  // The owner-only mark state; the store marks in code and has no SQL triggers (rust/docs/store/keyword.md).
  ...ownerOnlyMarks,
  // The large-page write guard's stored body size read (rust/docs/store/large-page.md).
  ...largePage,
  // The connect gate's persistence reads, answered from the unmanaged brain the store keeps (rust/docs/store/journal.md).
  ...connectGate,
  // The page and chunk statements a page import runs around its chunk write (rust/docs/store/import-members.md).
  ...importMembers,
  // Group C: the decide proposal tables (rust/docs/store/decide-proposals.md).
  ...decideProposals,
  // The field usage sample read of schema detect --fields (rust/docs/store/field-usage.md).
  ...fieldUsage,
  // The access-grant reads and the request-id lookup of the receipt operations (rust/docs/store/persistence.md).
  ...accessGrants,
  // The session cursor and checkpoint manifest of context_pack and delta (rust/docs/store/session_state.md).
  ...sessionState,
  // The access member and group writes and the active-member read (rust/docs/store/access-members.md).
  ...accessMembers,
  // The statements doctor checks ran through executeRaw (rust/docs/store/cli-reads-doctor.md).
  // The second doctor set: served, answered empty where the store keeps no writer, or left out to refuse (rust/docs/store/cli-reads-doctor-derived.md).
  ...doctorDerived,
  // The persistence checks' request journal and counter reads (rust/docs/store/cli-reads-doctor-per.md).
  ...doctorPersistence,
  ...doctorPages,
  ...doctorTallies,
  // Search and knowledge doctor reads (rust/docs/store/cli-reads-doctor-search.md).
  ...doctorSearch,
  ...doctorAcc,
  // Doctor reads of the checks from the main join (rust/docs/store/cli-reads-doctor-join.md).
  ...doctorJoin,
  // The op_checkpoints and ingest_log statements doctor ran through executeRaw (rust/docs/store/cli-reads-doctor-checkpoints.md).
  ...doctorCheckpoints,
  // Doctor terminal reads: the grouped terminal write failure aggregate, its drill-down batch and the open-pass blocker statements doctor ran through executeRaw (rust/docs/store/cli-reads-doctor-terminal.md).
  ...doctorTerminal,
  // Doctor brain reads: the page, tag, fact, source and checkpoint statements the storage, archive, backup, git-hold and connector checks ran through executeRaw (rust/docs/store/cli-reads-doctor-brain.md).
  ...doctorBrain,
  // Doctor sync reads: the managed-sync cursor, failure and orphan statements doctor ran through executeRaw (rust/docs/store/cli-reads-doctor-sync.md).
  ...doctorSync,
  // The doctor reads over sources (rust/docs/store/cli-reads-doctor-src.md).
  ...doctorSources,
  // The doctor facts, fence and trust reads (rust/docs/store/cli-reads-doctor-facts-trust.md).
  ...doctorFactsTrust,
  ...fenceCensus,
  // Group A: the decide store (rust/docs/store/decide-store.md).
  ...decideStore,
  // The source-side reads of `gbrain migrate --to <engine>` (rust/docs/store/engine-migration.md).
  ...engineMigration,
  // The synopsis tier's configuration read (rust/docs/store/synopsis-tier.md).
  ...synopsisTier,
  // The remote links effect's edge reads and writes and its batch re-arm (rust/docs/store/remote-links.md).
  ...remoteLinks,
  // The facts backstop effect's two extraction reads (rust/docs/store/jobs.md, "Facts extraction reads").
  ...factsBackstop,
  // The preview reads of gbrain repair visibility (rust/docs/store/repair-applies.md).
  ...visibilityScans,
  // The volunteered-page log insert and usage read (rust/docs/store/volunteer-events.md).
  ...volunteerEvents,
  // The page-list, slug-source, access and connector-status reads (rust/docs/store/list-reads.md).
  ...listReads,
  // The dream cycle's persistence journal reads (rust/docs/store/dream.md, "Dream cycle statements").
  // A page publication's fence projection and fence guard statements, tier-only row changes and the unwithdrawn-facts restore (rust/docs/store/facts.md, "The fence projection's statements").
  ...fenceProjection,
  // Access reads the store answers (rust/docs/store/access-members.md).
  ...access,
} as const satisfies { [K in keyof BrainEngine]?: (brain: never, ...args: never[]) => Promise<unknown> };

export type ServedMember = keyof typeof STORE_MEMBERS;
