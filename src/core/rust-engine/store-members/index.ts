import { renameSource, advanceSourceCommit as producer0 } from './cli-sources-producers6a.ts';
import { recordHeldGenerationRow as producer1 } from './derived-generations.ts';
import { readDoctorSources as producer2 } from './doctor-sources-producers6a.ts';
import { writeManualLinkTransitions as producer3 } from './link-temporal-producers6a.ts';
import { writeLinkRelationshipState as producer4 } from './link-temporal-producers6a.ts';
import { listAttendedOriginSlugs as cut0 } from './part6a-cli-reads-import.ts';
import { listStaleSyncSourceIds as cut1 } from './part6a-cli-sources.ts';
import { lockAllSourceRows as cut2 } from './part6a-cli-sources.ts';
import { readSoleSourceId as cut3 } from './part6a-cli-sources.ts';
import { writeSourceUpstreamObservation as cut4 } from './part6a-cli-sources.ts';
import { listMalformedReaderPages as cut5 } from './doctor-acc.ts';
import { listRecentReaderNarrowings as cut6 } from './doctor-acc.ts';
import { listUnknownReaders as cut7 } from './doctor-acc.ts';
import { listTrustClaimTargets as cut8 } from './doctor-facts-trust.ts';
import { countDefaultSourceFiles as cut9 } from './doctor-sources.ts';
import { listAdoptedSkillPackSourceIds as cut10 } from './doctor-sources.ts';
import { listCheckoutRoots as cut11 } from './doctor-sources.ts';
import { listGuestSourceRows as cut12 } from './doctor-sources.ts';
import { listPendingRoster as cut13 } from './doctor-sources.ts';
import { listCatalogForeignKeys as cut14 } from './graduation-catalog.ts';
import { hasOAuthBoundSourceColumn as cut15 } from './graduation-drain.ts';
import { listDanglingOAuthClients as cut16 } from './graduation-drain.ts';
import { readSourceChunkerVersion as cut17 } from './part6a-import-members.ts';
import { setSourceChunkerVersion as cut18 } from './part6a-import-members.ts';
import { probePageTypes as cut19 } from './part6a-link-queries.ts';
import { readLongPageSizes as cut20 } from './part6a-link-queries.ts';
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
import { logChatUsage as cut36, readChatUsage as cut41 } from './telemetry.ts';
import { moveTwinRelationships as cut37 } from './twin-merge.ts';
import { deleteVolunteerEventsOlderThan as cut38 } from './volunteer-events.ts';
import { insertVolunteerEvents as cut39 } from './volunteer-events.ts';
import { readVolunteerUsage as cut40 } from './volunteer-events.ts';
/**
 * The BrainEngine members the Rust engine serves from its store, keyed by member name. `RustEngine` installs each on its
 * prototype (rust-engine.ts); a member in `RUST_ENGINE_MEMBERS` that is not here refuses with `engine_capability_missing`.
 */
import * as opCheckpoint from './op-checkpoint.ts';
import type { BrainEngine } from '../../engine.ts';
import type { StoreMember } from './common.ts';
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

/** Schema is created when the store opens (rust/README.md, `brain.open`), so there is nothing left for initSchema to run. */
const initSchema: StoreMember<[], void> = async () => undefined;

export const STORE_MEMBERS = {
  renameSource,
  initSchema,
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
  listAdoptedSkillPackSourceIds: cut10,
  listCheckoutRoots: cut11,
  listGuestSourceRows: cut12,
  listPendingRoster: cut13,
  listCatalogForeignKeys: cut14,
  hasOAuthBoundSourceColumn: cut15,
  listDanglingOAuthClients: cut16,
  readSourceChunkerVersion: cut17,
  setSourceChunkerVersion: cut18,
  probePageTypes: cut19,
  readLongPageSizes: cut20,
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
  readChatUsage: cut41,
  moveTwinRelationships: cut37,
  deleteVolunteerEventsOlderThan: cut38,
  insertVolunteerEvents: cut39,
  readVolunteerUsage: cut40,
  ...config, ...sources, ...tags, ...versions, ...chunks, ...search, ...links, ...graph, ...timeline,
  getPage: pages.getPage, readPageSnapshot: pages.readPageSnapshot, putPage: pages.putPage, deletePage: pages.deletePage,
  softDeletePage: pages.softDeletePage, restorePage: pages.restorePage, listPages: pages.listPages, resolveSlugs: pages.resolveSlugs,
  // Planned families: a member is served once its family file exports it.
  ...pageOps, ...extraction, ...aliases, ...pageBody, ...facts, ...ontology, ...takes, ...contradictions, ...dream,
  ...evalCapture, ...codeEdges, ...salience, ...stats, ...rawFiles, ...linkQueries, ...timelineQueries, ...keyword,
  ...chunkQueries, ...vectors, ...embeddings, ...transactions, ...relations,
  // The field usage sample read of schema detect --fields (rust/docs/store/field-usage.md).
  ...fieldUsage,
  // The decide proposal lanes and decide store (rust/docs/store/decide-proposals.md), and the open loops (rust/docs/store/facts.md).
  ...decideProposals, ...decideStore, ...openLoops, ...opCheckpoint,
  // Typed reads that CLI paths ran through executeRaw (docs/research/rust-cli-executeraw-map.md).
  ...cliReadsSearchPages,
  // Queue health reads (rust/crates/gbrain-store/src/jobs/health.rs).
  ...jobsHealth,
  // Import-path members: source and resolver reads, persistence identity and mode, cycle locks, the seal read.
  ...cliSources, ...cliReadsImport, ...cliEntities, ...importMembers, ...jobs, ...persistenceIdentity, ...persistence, ...writerAdmin,
  // Access reads the store answers (rust/docs/store/access-members.md).
  ...access,
} as const satisfies { [K in keyof BrainEngine]?: (brain: never, ...args: never[]) => Promise<unknown> };

export type ServedMember = keyof typeof STORE_MEMBERS;
