/**
 * The BrainEngine members the Rust engine serves from its store, keyed by member name. `RustEngine` installs each on its
 * prototype (rust-engine.ts); a member in `RUST_ENGINE_MEMBERS` that is not here refuses with `engine_capability_missing`.
 */
import type { BrainEngine } from '../../engine.ts';
import * as config from './config.ts';
import * as search from './search.ts';
import * as sources from './sources.ts';
import * as versions from './versions.ts';
// One module per planned family (docs/designs/RUST_ENGINE_INTERFACES.md), each listed once so building one edits
// only its own file.
import * as pageOps from './page-ops.ts';
import * as fenceRepairRecords from './fence-repair-records.ts';
import * as pageBody from './page-body.ts';
import * as facts from './facts.ts';
import * as ontology from './ontology.ts';
import * as takes from './takes.ts';
import * as contradictions from './contradictions.ts';
import * as dream from './dream.ts';
import * as stats from './stats.ts';
import * as linkQueries from './link-queries.ts';
import * as chunkQueries from './chunk-queries.ts';
import * as transactions from './transactions.ts';
import * as relations from './relations.ts';
import * as trustWithdrawals from './trust-withdrawals.ts';
import * as openLoops from './open-loops.ts';
import * as cliSources from './cli-sources.ts';
import * as cliReadsImport from './cli-reads-import.ts';
import * as listReads from './list-reads.ts';
import * as cliReadsOps from './cli-reads-ops.ts';
import * as cliReadsSearchPages from './cli-reads-search-pages.ts';
import * as wantedLinks from './wanted-links.ts';
import * as persistence from './persistence.ts';
import * as syncHoldStore from './sync-hold-store.ts';
import * as cliEntities from './cli-entities.ts';
import * as fenceHolds from './fence-holds.ts';
import * as derivedGenerations from './derived-generations.ts';
import * as factsCycle from './facts-cycle.ts';
import * as factsPurge from './facts-purge.ts';
import * as purgePlan from './purge-plan.ts';
import * as beliefPurge from './belief-purge.ts';
import * as beliefPurgeLedger from './belief-purge-ledger.ts';
import * as factsWritePath from './facts-write-path.ts';
import * as factsRemember from './facts-remember.ts';
import * as checkpointValidation from './checkpoint-validation.ts';
import * as pagePurgeJournal from './page-purge-journal.ts';
import * as pagePurgeScrubs from './page-purge-scrubs.ts';
import * as purgeReceipt from './purge-receipt.ts';
import * as memoryMutationReads from './memory-mutation-reads.ts';
import * as jobs from './jobs.ts';
import * as housekeeping from './housekeeping.ts';
import * as ownerScans from './owner-scans.ts';
import * as effectWorker from './effect-worker.ts';
import * as writeMisc from './write-misc.ts';
import * as writerRelease from './writer-release.ts';
import * as persistenceUpkeep from './persistence-upkeep.ts';
import * as gitDurability from './git-durability.ts';
import * as topologyStore from './topology-store.ts';
import * as groupPublishStore from './group-publish-store.ts';
import * as managedSyncStore from './managed-sync-store.ts';
import * as opCheckpoint from './op-checkpoint.ts';
import * as syncRunReads from './sync-run-reads.ts';
import * as writeGuards from './write-guards.ts';
import * as pageVisibility from './page-visibility.ts';
import * as importMembers from './import-members.ts';
// Group C: decide proposals and review proposals (rust/docs/store/decide-proposals.md).
import * as decideProposals from './decide-proposals.ts';
import * as fieldUsage from './field-usage.ts';
import * as decideStore from './decide-store.ts';
import * as writeContext from './write-context.ts';
import * as doctorPersistence from './doctor-persistence.ts';
import * as doctorCheckpoints from './doctor-checkpoints.ts';
import * as fenceCensus from './fence-census.ts';
import * as cliReadsExport from './cli-reads-export.ts';
import * as beliefLedger from './belief-ledger.ts';
import * as gitHolds from './git-holds.ts';
import * as access from './access.ts';
import type { StoreMember } from './common.ts';
import * as chunks from './chunks.ts';
import * as graph from './graph.ts';
import * as links from './links.ts';
import * as pages from './pages.ts';
import * as tags from './tags.ts';
import * as timeline from './timeline.ts';
import * as extraction from './extraction.ts';
import * as aliases from './aliases.ts';
import * as evalCapture from './eval-capture.ts';
import * as codeEdges from './code-edges.ts';
import * as salience from './salience.ts';
import * as rawFiles from './raw-files.ts';
import * as timelineQueries from './timeline-queries.ts';
import * as keyword from './keyword.ts';
import * as vectors from './vectors.ts';
import * as embeddings from './embeddings.ts';
import * as jobsHealth from './jobs-health.ts';
import * as persistenceIdentity from './persistence-identity.ts';
import * as writerAdmin from './writer-admin.ts';

/** Schema is created when the store opens (rust/README.md, `brain.open`), so there is nothing left for initSchema to run. */
const initSchema: StoreMember<[], void> = async () => undefined;

const { readBrainMode: _brainModeHelper, ...writerReleaseMembers } = writerRelease;

export const STORE_MEMBERS = {
  initSchema,
  ...config, ...sources, ...tags, ...versions, ...chunks, ...search, ...links, ...graph, ...timeline,
  getPage: pages.getPage, readPageSnapshot: pages.readPageSnapshot, putPage: pages.putPage, deletePage: pages.deletePage,
  softDeletePage: pages.softDeletePage, restorePage: pages.restorePage, listPages: pages.listPages, resolveSlugs: pages.resolveSlugs,
  // Planned families: a member is served once its family file exports it.
  ...pageOps, ...fenceRepairRecords, ...extraction, ...aliases, ...pageBody, ...facts, ...ontology, ...takes, ...contradictions, ...dream,
  ...evalCapture, ...codeEdges, ...salience, ...stats, ...rawFiles, ...linkQueries, ...timelineQueries, ...keyword,
  ...chunkQueries, ...vectors, ...embeddings, ...transactions, ...writeContext, ...relations, ...wantedLinks, ...trustWithdrawals, ...openLoops,
  // The minion queue and its cycle locks (rust/crates/gbrain-store/src/jobs.rs).
  ...jobs,
  ...cliSources,
  // Typed reads that CLI paths ran through executeRaw (docs/research/rust-cli-executeraw-map.md).
  ...cliReadsImport, ...cliReadsOps, ...cliReadsSearchPages,
  // Queue health reads (rust/crates/gbrain-store/src/jobs/health.rs).
  ...jobsHealth,
  // The reads gbrain export makes (rust/docs/store/cli-reads-export.md).
  ...cliReadsExport,
  ...cliEntities, ...fenceHolds, ...derivedGenerations, ...factsCycle, ...factsPurge, ...purgePlan, ...beliefPurge, ...beliefPurgeLedger, ...factsRemember, ...factsWritePath,
  // Belief ledger writes and the append's reads (rust/docs/store/trust.md, "The belief ledger").
  ...beliefLedger,
  ...checkpointValidation,
  // The journal statements of a page purge's sweep and intent redaction (rust/docs/store/persistence.md).
  ...pagePurgeJournal,
  ...pagePurgeScrubs,
  // The reads a page purge's receipt and verification make on the brain's own tables (rust/docs/store/pages.md).
  ...purgeReceipt,
  ...memoryMutationReads,
  // The persistence brain identity the store already keeps (rust/docs/store/journal.md).
  ...persistenceIdentity,
  ...persistence, ...housekeeping, ...ownerScans, ...effectWorker,
  // The git sync hold store and managed sync pass rows, kept as op checkpoint rows (rust/docs/store/persistence.md, "Checkpoint rows").
  ...syncHoldStore,
  ...writeMisc,
  // Writer administration: the reviewed state digest, the operator lock, transfer prepare and cancel (same section).
  ...writerAdmin,
  // Writer activation, deactivation and the pre-activation release over the stored brain mode (same doc, "Writer release").
  // `readBrainMode` is the module's shared brain-mode read for other members, not a BrainEngine member, so it is not served.
  ...writerReleaseMembers,
  // The write journal's upkeep statements (rust/docs/store/persistence.md, "Upkeep").
  ...persistenceUpkeep,
  ...gitDurability,
  ...topologyStore,
  ...groupPublishStore,
  ...managedSyncStore,
  ...opCheckpoint,
  ...syncRunReads,
  ...gitHolds,
  // The page write guards a page write runs around the page row (rust/docs/store/write-guards.md).
  ...writeGuards,
  // The page visibility guards a remote page write runs (rust/docs/store/page-visibility.md).
  ...pageVisibility,
  // The page and chunk statements a page import runs around its chunk write (rust/docs/store/import-members.md).
  ...importMembers,
  // Group C: the decide proposal tables (rust/docs/store/decide-proposals.md).
  ...decideProposals,
  // The field usage sample read of schema detect --fields (rust/docs/store/field-usage.md).
  ...fieldUsage,
  // The persistence checks' request journal and counter reads (rust/docs/store/cli-reads-doctor-per.md).
  ...doctorPersistence,
  // The op_checkpoints and ingest_log statements doctor ran through executeRaw (rust/docs/store/cli-reads-doctor-checkpoints.md).
  ...doctorCheckpoints,
  ...fenceCensus,
  // Group A: the decide store (rust/docs/store/decide-store.md).
  ...decideStore,
  // The page-list, slug-source, access and connector-status reads (rust/docs/store/list-reads.md).
  ...listReads,
  // Access reads the store answers (rust/docs/store/access-members.md).
  ...access,
} as const satisfies { [K in keyof BrainEngine]?: (brain: never, ...args: never[]) => Promise<unknown> };

export type ServedMember = keyof typeof STORE_MEMBERS;
