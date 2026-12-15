/**
 * The write map (shadow follow, plan PR 1): for every BrainEngine member that changes the primary brain, which rows or
 * relations it changed, so the wrapper can tell the follower what to re-read after the commit.
 *
 * A spec has `tables` (what the member can write at all: the relation-level answer when the wrapper cannot or should
 * not be precise, and what a rejected standalone call publishes) and a `plan(args, result)` returning targets, or
 * null for the relation-level answer. A target is a relation plus a selector on its own columns; a `PageRef` value is a
 * (slug, source) pair the wrapper turns into the page id before the call. `del` marks a target whose matching rows the
 * write can delete or re-key, so the wrapper reads their primary keys first. `late` plans run after the call from its
 * result (new row ids), never delete, and never take page refs.
 *
 * Classes: a member listed in WRITE_MAP is mapped. IGNORED_MEMBERS never change data the shadow copies (lifecycle,
 * locks, logs, caches, the segmented-body staging tables). A name starting with a read prefix is a read and not a
 * write (`resolveTake` starts with one, and is in WRITE_MAP, which is checked first). Any other member is unmapped: the wrapper publishes `invalid`. Getters such as
 * `db` and `engineSql` cannot be intercepted, so SQL run on those escapes the wrapper; reconcile covers it.
 */
export class PageRef {
  constructor(readonly slug: string, readonly source_id: string) {}
}
export type SelectorValue = string | PageRef;
/** `sel` undefined means the whole relation. */
export interface Target { relation: string; sel?: Record<string, SelectorValue>; del?: boolean }
export interface WriteSpec {
  tables: readonly string[];
  plan?: (args: any[], result?: any) => Target[] | null;
  late?: boolean;
  /** The one table a call writes, for a member that takes its table as an argument; a call it does not name is counted under the first of `tables`. */
  family?: (args: any[]) => string | undefined;
}

const DEFAULT_SOURCE = 'default';
const ref = (slug: string, source?: string | null): PageRef => new PageRef(slug, source ?? DEFAULT_SOURCE);
const id = (value: unknown): string => String(value);
const pages = (slug: string, source?: string | null, del = false): Target => ({ relation: 'pages', sel: { source_id: source ?? DEFAULT_SOURCE, slug }, del });
const pageById = (pageId: unknown): Target => ({ relation: 'pages', sel: { id: id(pageId) } });
const child = (relation: string, slug: string, source?: string | null, del = false, extra: Record<string, string> = {}): Target =>
  ({ relation, sel: { page_id: ref(slug, source), ...extra }, del });
const childById = (relation: string, pageId: unknown, del = false, column = 'page_id'): Target => ({ relation, sel: { [column]: id(pageId) }, del });
const whole = (...relations: string[]): Target[] => relations.map((relation) => ({ relation }));
const each = <T>(rows: readonly T[] | undefined, f: (row: T) => Target[]): Target[] => (rows ?? []).flatMap(f);

const linkSide = (from: string, to: string, fromSource?: string | null, toSource?: string | null, del = false): Target =>
  ({ relation: 'links', sel: { from_page_id: ref(from, fromSource), to_page_id: ref(to, toSource) }, del });
/**
 * The relationship state a link write refreshes inside the engine (`refreshRelationships`, which runs on the engine itself and
 * not on the wrapper): the rows of the link's pair, which the refresh can write or remove.
 */
const pairState = (from: string, to: string, fromSource?: string | null, toSource?: string | null): Target =>
  ({ relation: 'link_relationships', sel: { from_page_id: ref(from, fromSource), to_page_id: ref(to, toSource) }, del: true });
/** Link writes whose pairs the arguments do not name (derived links by origin, links by link source): the whole state is re-read. */
const LINK_STATE: Target[] = whole('link_relationships', 'link_transitions');
const originLinks = (slug: string, source: string, del: boolean, extra: Record<string, string> = {}): Target[] => [
  { relation: 'links', sel: { origin_page_id: ref(slug, source), ...extra }, del },
  { relation: 'links', sel: { from_page_id: ref(slug, source), ...extra }, del },
];
// Writes a member makes through triggers or its own cleanup, so its arguments do not name them.
/** BEFORE DELETE triggers on pages, facts, takes and timeline_entries (and sources changes) write the owner-only marks. */
const OWNER_MARKS: Target[] = whole('owner_only_marks');
/** What deleting a page leaves behind by slug (no foreign key): deletePages scrubs these stores. */
const SLUG_STORES: Target[] = whole('slug_aliases', 'page_aliases', 'slug_rename_history', 'open_loops');
/** A page write that carries `readable_by` frontmatter sets this config flag (trigger pages_access_mark_restricted). */
const RESTRICTIONS_FLAG: Target = { relation: 'config', sel: { key: 'access.restrictions_present' } };
const derivedLinks = (origin: { slug: string; sourceId: string }): Target[] => [
  ...originLinks(origin.slug, origin.sourceId, true),
  { relation: 'wanted_links', sel: { origin_page_id: ref(origin.slug, origin.sourceId) }, del: true },
  pages(origin.slug, origin.sourceId),
];

export const WRITE_MAP: Record<string, WriteSpec> = {
  // part7b-71a
  // part7b-71b
  // part7b-72
  // part7b-7375
  fillProvenAttribution: {
    tables: ['pages', 'page_versions', 'facts'], late: true,
    // One phase per call, counted under its own table as the raw UPDATE it replaced was.
    family: (a) => (typeof a[0] === 'string' && ['pages', 'page_versions', 'facts'].includes(a[0]) ? a[0] : undefined),
    plan: (a, r) => (Array.isArray(r) ? r.map((rowId: unknown): Target => ({ relation: a[0], sel: { id: id(rowId) } })) : null),
  },
  // part7b-74
  // part7b-74-a1
  // part7b-74-a2
  // part7b-74-b
  expireFactWithNote: { tables: ['facts'], plan: (a) => [{ relation: 'facts', sel: { id: id(a[1]) } }] },
  expirePageFactsBySource: { tables: ['facts'], plan: (a) => [{ relation: 'facts', sel: { source_id: a[0], source_markdown_slug: a[1] } }] },
  restoreRedactedFactTexts: { tables: ['facts'], plan: (a) => a[1].map((r: { id: unknown }): Target => ({ relation: 'facts', sel: { id: id(r.id) } })) },
  // part7b-74-c1
  // part7b-74-c2
  // part7b-74-d
  restoreUnwithdrawnFact: { tables: ['facts'], plan: (a) => [{ relation: 'facts', sel: { id: id(a[0]?.id) } }] },
  // part7b-76
  upsertTakeHorizon: { tables: ['take_horizons'] },
  deleteTakeHorizon: { tables: ['take_horizons'] },
  // Pages
  putPage: { tables: ['pages', 'config'], plan: (a) => [pages(a[0], a[2]?.sourceId), RESTRICTIONS_FLAG] },
  deletePage: { tables: ['pages', 'owner_only_marks'], plan: (a) => [pages(a[0], a[1]?.sourceId, true), ...OWNER_MARKS] },
  deletePages: {
    tables: ['pages', 'owner_only_marks', 'slug_aliases', 'page_aliases', 'slug_rename_history', 'open_loops'],
    plan: (a) => [...each<string>(a[0], (slug) => [pages(slug, a[1]?.sourceId, true)]), ...OWNER_MARKS, ...SLUG_STORES],
  },
  softDeletePage: { tables: ['pages'], plan: (a) => [pages(a[0], a[1]?.sourceId)] },
  softDeletePages: { tables: ['pages'], plan: (a) => each<string>(a[0], (slug) => [pages(slug, a[1]?.sourceId)]) },
  restorePage: { tables: ['pages'], plan: (a) => [pages(a[0], a[1]?.sourceId)] },
  purgeDeletedPages: { tables: ['pages', 'owner_only_marks', 'slug_aliases', 'page_aliases', 'slug_rename_history', 'open_loops'], plan: (a) => (a[1]?.dryRun ? [] : null) },
  updateSlug: {
    tables: ['pages', 'slug_aliases', 'slug_rename_history', 'page_versions', 'page_aliases', 'facts', 'fact_withdrawals', 'owner_only_marks'],
    // A rename also snapshots the page, rebinds facts, aliases and withdrawals to the new slug, and can delete a fact on either slug.
    plan: (a) => [
      pages(a[1], a[2]?.sourceId), ...whole('slug_aliases', 'slug_rename_history', 'page_aliases', 'fact_withdrawals'), child('page_versions', a[0], a[2]?.sourceId),
      ...[a[0], a[1]].flatMap((slug) => ['entity_slug', 'source_markdown_slug'].map((column): Target => ({ relation: 'facts', sel: { [column]: slug }, del: true }))), ...OWNER_MARKS,
    ],
  },
  refreshPageBody: { tables: ['pages'], plan: (a) => [pages(a[0], a[1])] },
  refreshPageOrigin: { tables: ['pages'], plan: (a) => [pages(a[0], a[1]?.sourceId)] },
  updatePageContextualRetrievalState: {
    tables: ['pages', 'content_chunks'],
    plan: (a) => [pages(a[0], a[1]), child('content_chunks', a[0], a[1])],
  },
  stripStaleFrontmatterKeys: { tables: ['pages'], plan: (a) => each<number>(a[0]?.ids, (pid) => [pageById(pid)]) },
  markPagesExtractedBatch: { tables: ['pages'], plan: (a) => each<any>(a[0], (r) => [pages(r.slug, r.source_id)]) },
  markPagesAttendanceBlocked: { tables: ['pages'], plan: (a) => each<any>(a[0], (r) => [pages(r.slug, r.source_id)]) },
  setPageEmbeddingSignature: { tables: ['pages'], plan: (a) => [pages(a[0], a[1]?.sourceId)] },
  setChunkerVersion: { tables: ['pages'], plan: (a) => [pages(a[0], a[2]?.sourceId)] },
  writeTextProjectionSeal: { tables: ['pages'], plan: (a) => [pages(a[0], a[1]?.sourceId)] },
  revertToVersion: { tables: ['pages', 'config'], plan: (a) => [pages(a[0], a[2]?.sourceId), RESTRICTIONS_FLAG] },
  setEmotionalWeightBatch: { tables: ['pages'], plan: (a) => each<any>(a[0], (r) => [pages(r.slug, r.source_id)]) },
  invalidateWithdrawnPages: { tables: ['pages'], plan: (a) => each<string>(a[1], (slug) => [pages(slug, a[0])]) },
  createSegmentedPageShell: { tables: ['pages', 'config'], plan: (a) => [pages(a[0], a[2]?.sourceId), RESTRICTIONS_FLAG] },
  sealSegmentedPage: { tables: ['pages'], plan: (a) => [pageById(a[0])] },
  // Tags (a tag write also moves pages.knowledge_revision)
  addTag: { tables: ['tags', 'pages'], plan: (a) => [child('tags', a[0], a[2]?.sourceId, false, { tag: a[1] }), pages(a[0], a[2]?.sourceId)] },
  removeTag: { tables: ['tags', 'pages'], plan: (a) => [child('tags', a[0], a[2]?.sourceId, true, { tag: a[1] }), pages(a[0], a[2]?.sourceId)] },
  pruneFrontmatterTags: { tables: ['tags', 'pages'], plan: (a) => [child('tags', a[0], a[2]?.sourceId, true), pages(a[0], a[2]?.sourceId)] },
  addPageTagsById: { tables: ['tags', 'pages'], plan: (a) => [childById('tags', a[0]), pageById(a[0])] },
  // Chunks
  upsertChunks: { tables: ['content_chunks', 'pages'], plan: (a) => [child('content_chunks', a[0], a[2]?.sourceId, true), pages(a[0], a[2]?.sourceId)] },
  sealChunks: { tables: ['content_chunks', 'pages'], plan: (a) => [child('content_chunks', a[0], a[2]?.sourceId), pages(a[0], a[2]?.sourceId)] },
  deleteChunks: { tables: ['content_chunks', 'pages'], plan: (a) => [child('content_chunks', a[0], a[1]?.sourceId, true), pages(a[0], a[1]?.sourceId)] },
  deleteChunksExcept: { tables: ['content_chunks', 'pages'], plan: (a) => [child('content_chunks', a[0], a[2]?.sourceId, true), pages(a[0], a[2]?.sourceId)] },
  moveChunkIndexes: { tables: ['content_chunks'], plan: (a) => [childById('content_chunks', a[0], true)] },
  invalidateStaleSignatureEmbeddings: { tables: ['content_chunks'] },
  invalidateContentDriftEmbeddings: { tables: ['content_chunks'] },
  flipBodyGeneration: { tables: ['pages', 'content_chunks'], plan: (a) => [pageById(a[0]?.pageId), childById('content_chunks', a[0]?.pageId, true)] },
  stageSegmentChunks: { tables: ['content_chunks'], plan: (a) => [childById('content_chunks', a[0])] },
  sweepSegments: { tables: ['content_chunks'] },
  // Links
  addLink: { tables: ['links', 'link_relationships'], plan: (a) => [linkSide(a[0], a[1], a[7]?.fromSourceId, a[7]?.toSourceId), pairState(a[0], a[1], a[7]?.fromSourceId, a[7]?.toSourceId)] },
  removeLink: { tables: ['links', 'link_relationships'], plan: (a) => [linkSide(a[0], a[1], a[4]?.fromSourceId, a[4]?.toSourceId, true), pairState(a[0], a[1], a[4]?.fromSourceId, a[4]?.toSourceId)] },
  removeLinksByPagesAndSource: {
    tables: ['links', 'link_relationships'],
    plan: (a) => [...each<any>(a[0], (p) => originLinks(p.slug, p.source_id, true, { link_source: a[1]?.linkSource })), ...whole('link_relationships')],
  },
  addLinksBatch: {
    tables: ['links', 'link_relationships'],
    plan: (a) => each<any>(a[0], (l) => [
      { relation: 'links', sel: { from_page_id: ref(l.from_slug, l.from_source_id) } },
      pairState(l.from_slug, l.to_slug, l.from_source_id, l.to_source_id),
    ]),
  },
  replaceDerivedLinks: { tables: ['links', 'wanted_links', 'pages', 'link_relationships', 'link_transitions'], plan: (a) => [...derivedLinks(a[0]), ...LINK_STATE] },
  replaceDerivedLinksBatch: { tables: ['links', 'wanted_links', 'pages', 'link_relationships', 'link_transitions'], plan: (a) => [...each<any>(a[0], (item) => derivedLinks(item.origin)), ...LINK_STATE] },
  replaceWantedLinkRows: { tables: ['wanted_links'], plan: (a) => [{ relation: 'wanted_links', sel: { origin_page_id: id(a[0]?.pageId) }, del: true }] },
  // Timeline
  addTimelineEntry: { tables: ['timeline_entries'], plan: (a) => [child('timeline_entries', a[0], a[2]?.sourceId)] },
  addTimelineEntriesBatch: { tables: ['timeline_entries'], plan: (a) => each<any>(a[0], (e) => [child('timeline_entries', e.slug, e.source_id)]) },
  upsertEventProjection: { tables: ['timeline_entries'], plan: (a) => [child('timeline_entries', a[0]?.depthSlug, a[0]?.sourceId)] },
  removeTimelineRows: { tables: ['timeline_entries', 'owner_only_marks'], plan: (a) => [childById('timeline_entries', a[0], true), ...OWNER_MARKS] },
  deleteTimelineRows: { tables: ['timeline_entries', 'owner_only_marks'], plan: (a) => [childById('timeline_entries', a[0], true), ...OWNER_MARKS] },
  // Canonical projection keeps the raw DELETE's whole-relation follower effect.
  deleteCanonicalTimelineRows: { tables: ['timeline_entries'] },
  deleteCanonicalTakeRows: { tables: ['takes'] },
  refreshCanonicalTimelineDetails: { tables: ['timeline_entries'] },
  upsertOpenLoop: { tables: ['open_loops'] },
  closeOpenLoop: { tables: ['open_loops'], plan: (a) => [{ relation: 'open_loops', sel: { id: id(a[1]) } }] },
  attachSourcePath: { tables: ['sources', 'owner_only_marks'], plan: (a) => [{ relation: 'sources', sel: { id: a[0] } }, ...OWNER_MARKS] },
  updateTimelineDetails: { tables: ['timeline_entries'], plan: (a) => [childById('timeline_entries', a[0])] },
  // Facts
  insertFact: {
    tables: ['facts'], late: true,
    plan: (a, r) => [{ relation: 'facts', sel: { id: id(r?.id) } }, ...(a[1]?.supersedeId != null ? [{ relation: 'facts', sel: { id: id(a[1].supersedeId) } }] : [])],
  },
  insertFacts: {
    tables: ['facts', 'owner_only_marks'], late: true,
    plan: (a, r) => (a[2]?.deleteForPageFirst || !Array.isArray(r?.ids) ? null : r.ids.map((fid: unknown) => ({ relation: 'facts', sel: { id: id(fid) } }))),
  },
  deleteFactsForPage: { tables: ['facts', 'owner_only_marks'], plan: (a) => [{ relation: 'facts', sel: { source_id: a[1], source_markdown_slug: a[0] }, del: true }, ...OWNER_MARKS] },
  deleteProbePageFacts: { tables: ['facts', 'owner_only_marks'], plan: (a) => [...each(a[1] as readonly string[] | undefined, (slug) => [{ relation: 'facts', sel: { source_id: a[0], source_markdown_slug: slug }, del: true }]), ...OWNER_MARKS] },
  expireFact: { tables: ['facts'], plan: (a) => [{ relation: 'facts', sel: { id: id(a[0]) } }] },
  consolidateFact: { tables: ['facts'], plan: (a) => [{ relation: 'facts', sel: { id: id(a[0]) } }] },
  // The remember supersede (master: raw SQL, which follows the whole facts relation).
  retireSupersededFact: { tables: ['facts'], plan: () => null },
  migrateFactsToCanonical: { tables: ['facts', 'owner_only_marks'] },
  mergeOntologyFact: { tables: ['facts', 'owner_only_marks'] },
  // Takes
  addTakesBatch: { tables: ['takes'], plan: (a) => each<any>(a[0], (t) => [childById('takes', t.page_id)]) },
  updateTakeEmbeddings: { tables: ['takes'], plan: (a) => each<any>(a[0], (t) => [{ relation: 'takes', sel: { id: id(t.take_id) } }]) },
  updateTake: { tables: ['takes'], plan: (a) => [{ relation: 'takes', sel: { page_id: id(a[0]), row_num: id(a[1]) } }] },
  resolveTake: { tables: ['takes'], plan: (a) => [{ relation: 'takes', sel: { page_id: id(a[0]), row_num: id(a[1]) } }] },
  supersedeTake: { tables: ['takes'], plan: (a) => [childById('takes', a[0])] },
  deleteTakeRows: { tables: ['takes', 'owner_only_marks'], plan: (a) => [childById('takes', a[0], true), ...OWNER_MARKS] },
  addSynthesisEvidence: { tables: ['synthesis_evidence'], plan: (a) => each<any>(a[0], (e) => [childById('synthesis_evidence', e.synthesis_page_id, false, 'synthesis_page_id')]) },
  // Everything else with a precise home
  putRawData: { tables: ['raw_data'], plan: (a) => [child('raw_data', a[0], a[3]?.sourceId, false, { source: a[1] })] },
  upsertFile: { tables: ['files'], plan: (a) => [{ relation: 'files', sel: { source_id: a[0]?.source_id ?? DEFAULT_SOURCE, storage_path: a[0]?.storage_path } }] },
  setConfig: { tables: ['config'], plan: (a) => [{ relation: 'config', sel: { key: a[0] } }] },
  unsetConfig: { tables: ['config'], plan: (a) => [{ relation: 'config', sel: { key: a[0] }, del: true }] },
  setPageAliases: { tables: ['page_aliases'], plan: (a) => [{ relation: 'page_aliases', sel: { source_id: a[1], slug: a[0] }, del: true }] },
  replaceDerivedAliases: { tables: ['page_aliases'], plan: (a) => [{ relation: 'page_aliases', sel: { source_id: a[1], slug: a[0] }, del: true }] },
  updateSourceConfig: { tables: ['sources', 'owner_only_marks'], plan: (a) => [{ relation: 'sources', sel: { id: a[0] } }, ...OWNER_MARKS] },
  // The folder import's last-sync stamp on the source row: the row changes, and the sources trigger may rewrite the owner-only marks.
  markSourceSynced: { tables: ['sources', 'owner_only_marks'], plan: (a) => [{ relation: 'sources', sel: { id: a[0] } }, ...OWNER_MARKS] },
  // `sources add` without managed storage: Path B's insert and the #3903 attach set one source row, and the sources trigger may rewrite the owner-only marks.
  insertPathSource: { tables: ['sources', 'owner_only_marks'], plan: (a) => [{ relation: 'sources', sel: { id: a[0]?.id } }, ...OWNER_MARKS] },
  attachSourceLocalPath: { tables: ['sources', 'owner_only_marks'], plan: (a) => [{ relation: 'sources', sel: { id: a[0] } }, ...OWNER_MARKS] },
  // The sync's directory anchor write (writeSyncAnchor 'repo_path'): one source row's local_path; config is not named, so the owner-only trigger does not fire.
  setSourceAnchorPath: { tables: ['sources'], plan: (a) => [{ relation: 'sources', sel: { id: a[0] } }] },
  createVersion: { tables: ['page_versions'], plan: (a) => [child('page_versions', a[0], a[1]?.sourceId, true)] },
  // Relation-level: no stable selector on the member's arguments
  applyIdentityDecisions: { tables: ['entity_identities', 'entity_identity_reviews'] },
  addCodeEdges: { tables: ['code_edges_chunk', 'code_edges_symbol'] },
  deleteCodeEdgesForChunks: { tables: ['code_edges_chunk', 'code_edges_symbol'] },
  ownerOnlyMarkTriggers: { tables: ['owner_only_marks'], plan: (a) => (a[0]?.ensure ? null : []) },
  // The decide store (engine-sql/decide-store.ts, decide-proposals.ts): each member writes one table and names no stable selector.
  upsertDecideState: { tables: ['decide_state'] },
  deleteDecideState: { tables: ['decide_state'] },
  ensureDecideState: { tables: ['decide_state'] },
  insertDecideSpend: { tables: ['decide_spend'] },
  insertDecideReceipts: { tables: ['decision_receipts'] },
  pruneDecideReceipts: { tables: ['decision_receipts', 'decide_spend'] },
  insertDecideCalibration: { tables: ['decide_calibrations'] },
  storeDecideQualification: { tables: ['decide_calibrations'] },
  setDecideCalibrationRetired: { tables: ['decide_calibrations'] },
  insertDecideProposal: { tables: ['decide_proposals'] },
  transitionDecideProposal: { tables: ['decide_proposals'] },
  insertDecideReviewProposal: { tables: ['decide_review_proposals'] },
  transitionDecideReviewProposal: { tables: ['decide_review_proposals'] },
  applyDecideReviewQueue: { tables: ['decide_review_queue'] },
  applyDecideSweepDeferred: { tables: ['decide_sweep_deferred'] },
  // A tracked read's retrieval stamp: the raw statement it replaced (last-retrieved.ts BUMP_LAST_RETRIEVED_SQL) wrote only
  // page_retrievals, a table the follower does not copy, so a read never invalidates the follower's coverage.
  bumpPageRetrievals: { tables: ['page_retrievals'] },
  // A recovering publication's start stamp: the raw UPDATE it replaced (coordinator.ts publishMutation) invalidated
  // persistence_requests as a whole relation; this entry does the same (the item is labelled relation_level, not raw_sql,
  // and the follower never reads the label).
  startWriteRequestPublication: { tables: ['persistence_requests'] },
  // The settlement-time true-up's write: the raw CTE it replaced (receipt-true-up.ts) invalidated persistence_requests,
  // persistence_counters and config as whole relations; this entry does the same (labelled relation_level, not raw_sql;
  // the follower never reads the label). No plan.
  trueUpReservations: { tables: ['persistence_requests', 'persistence_counters', 'config'] },
};

/** A schema change: the copied tables may no longer match what the follower expects. */
export const SCHEMA_MEMBERS: ReadonlySet<string> = new Set(['runMigration']);

/** Members that never change data the shadow copies. */
export const IGNORED_MEMBERS: ReadonlySet<string> = new Set([
  // Connection lifecycle and plumbing (initSchema runs at startup; a migration it applies is runMigration's concern).
  'connect', 'connectForRestore', 'connectWithHeldLock', 'disconnect', 'reconnect', 'initSchema', 'registerBeforeDisconnect',
  // Registers a pool checkout listener (PostgresEngine only; the persistence consumer's gauge): no statement at all.
  'onCheckout',
  // part8-82: runs its callback between the two typed pause members, which the write map classifies on their own.
  'withManagedPersistencePaused',
  'closeRetainingLock', 'holdsDatastoreLock', 'batchRetry', 'applyTransactionSettings', 'disablePlannerNestLoop', 'restorePlannerNestLoop', 'setWriteSources', 'factRelinkAttemptsTableExists', 'applyForwardReferenceBootstrap',
  'lockPageKeys', 'lockRegisteredSourceIds', 'keywordBoundedRead', 'rewriteLinks', 'matchTakeRows',
  // Locks.
  'acquireCycleLock', 'refreshCycleLock', 'releaseCycleLock', 'deleteCycleLock', 'deleteCycleLockIfStale',
  // Logs, caches and machine-local state (not copied).
  'logIngest', 'logEvalCandidate', 'logEvalCaptureFailure', 'deleteEvalCandidatesBefore', 'writeContradictionsRun',
  'putContradictionCacheEntry', 'sweepContradictionCache', 'putDreamVerdict', 'sweepDreamVerdicts', 'putCodeTraversalCache',
  'clearCodeTraversalCache', 'insertLocalWriterRow',
  // Segmented-body staging and derivation tables (not copied).
  'allocateBodyOccurrenceIds', 'stageSegmentTexts', 'stageManifestRows', 'openBodyStaging', 'setBodyStagingState',
  'upsertSegmentDerivations', 'retireSegmentDerivations',
  // The memory proposal queue: the Rust store does not serve memory_proposals yet (rust/docs/store/seed.md lists it under "Gaps: not served by the Rust store"),
  // so the seed does not copy it, nothing follows it, and a row in it blocks a swap.
  'expireMemoryProposals', 'purgeMemoryProposals',
  // The applied-capture records (ingest_applied_captures): bookkeeping the seed does not copy (rust/docs/store/seed.md), so
  // the stale purge changes nothing the shadow follows.
  'purgeStaleAppliedCaptures',
]);

/**
 * The ignored members that do write the brain database (locks, logs, caches, staging). The follower does not copy them,
 * but a process that only calls them is still a writer, so the writer observer notes it (wrapper.ts mayWrite).
 */
export const IGNORED_WRITE_MEMBERS: ReadonlySet<string> = new Set([
  'acquireCycleLock', 'refreshCycleLock', 'releaseCycleLock', 'deleteCycleLock', 'deleteCycleLockIfStale',
  'logIngest', 'logEvalCandidate', 'logEvalCaptureFailure', 'deleteEvalCandidatesBefore', 'writeContradictionsRun',
  'putContradictionCacheEntry', 'sweepContradictionCache', 'putDreamVerdict', 'sweepDreamVerdicts', 'putCodeTraversalCache',
  'clearCodeTraversalCache', 'insertLocalWriterRow',
  'allocateBodyOccurrenceIds', 'stageSegmentTexts', 'stageManifestRows', 'openBodyStaging', 'setBodyStagingState',
  'upsertSegmentDerivations', 'retireSegmentDerivations',
]);

/** Members that run caller SQL; the wrapper parses it (sql-writes.ts). */
export const RAW_MEMBERS: ReadonlySet<string> = new Set(['executeRaw', 'executeRawDirect']);

const READ_PREFIX = /^(get|list|count|find|search|read|resolve|has|is|sum|cosines|traverse|relational|batchLoad|discover|load)/;
/** Read-only members whose names do not start with a read prefix (search-read helpers). */
export const READ_ONLY_MEMBERS: ReadonlySet<string> = new Set([
  // Lane-only receipt authority SELECT: master's raw SELECT published nothing.
  'localWriterReceiptGrant',
  // Lane-only endpoint SELECT: red-first follower coverage proves master's raw read publishes nothing.
  'listLinkEndpointPages',
  // Lane-only live alias SELECT; the raw SELECT publishes no follower invalidation.
  'readLiveSlugAliases',
  // part7b-71a
  // part7b-71b
  // part7b-72
  // part7b-7375
  // part7b-74
  // part7b-74-a1
  // part7b-74-a2
  // part7b-74-b
  // Selects the named rows FOR UPDATE and never commits a write.
  'lockFactRows',
  // The deferred-write expiry's hold lock: selects the hold row FOR NO KEY UPDATE or FOR SHARE and never writes (master sent it as raw SQL, which published nothing).
  'lockOverdueHold',
  // A publication's recovery recheck and its source and request locks: each selects (FOR UPDATE for the locks) and never
  // writes (master sent them as raw SQL from coordinator.ts publishMutation, which published nothing).
  'worktreeRecoveryBlocked', 'lockPublicationSource', 'lockWriteRequestForPublication',
  // part7b-74-c1
  // part7b-74-c2
  // part7b-74-d
  'listSegmentedPageSlugs', 'listLivePageIdsBySlugs', 'listLiveSlugSources', 'listRetainedVersionBodies', 'readPageSourcePath', 'readPageInlineBody',
  // part7b-76
  // part8-83
  'markTransactionReadOnly', 'sourceIdExists', 'entityFeatureCoverage', 'probeSlugSources',
  // part8-82: the owner-reach read selects rows and never writes.
  'ownerReachesFact',
  // C1 carry D-3: the resident's projection-queue window selects queue rows and never writes.
  'selectProjectionWindowJobs',
  // part8-82: the evals' harness catalog scan and the relational recall arm's seed read select rows and never write.
  'scanTextColumns', 'filterPageIdsByFrontmatter',
  'factsOrAliasesMayMatch', 'maxConversationRowNum', 'scanUnfencedFactRows',
  'readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch',
  // The held-move planners' page and due reads: they select rows and never write.
  'heldEntityPageDeleted', 'heldTargetPageLive', 'heldMoveDue',
  // These C1a members select rows (including locking reads) and never commit a write.
  'probeTargetRows', 'projectionRebuildProgress', 'maxFenceRowNum', 'probeNoopEmbeddingSettle', 'selectClaimableEffect', 'lockNoopEmbeddingWindow',
  // Part 6 diagnostics: these probes do not change stored rows.
  'edgeValidityCounts', 'linkRelationshipKeysForPages', 'probePageTypes', 'staleLinkRelationshipKeys',
  // Selects without writing: the replayed live generation of an operation, the held rows of one input pin, the pages still
  // at a named revision, and the brain-id row locked FOR UPDATE (a locking read that commits no write).
  'liveGenerationForOperation', 'heldGenerationRowsForInput', 'filterPagesAtRevision', 'lockSharedSkillBrainId',
  // Part 8.6: whether the propose_takes cache holds a page key (a SELECT; the name carries no read prefix).
  'takeProposalCached',
  // The notifier resident's fencing check: a SELECT of its own lease row (the name carries no read prefix).
  'holdsNotifierLease',
  'probePurgeDerivations', 'lockLivePagesByKey', 'pickValidTimeEdition', 'pageAwaitsRederive',
  'activeEmbeddingColId', 'aliasCanonicalRefs', 'generatedPagesIn', 'livePageIdsAt', 'pageCollapseFacts', 'pagesLinkingTo',
  'slugsEndingIn', 'supersedingPageSlugs',
  'dailyDecideSpend', 'decideConflictNoEntityCounts', 'decideSlotUsage',
  'normalizeFenceLines', 'hasNotifierCoverage', 'sampleDefaultHashTwinSlugs', 'sampleEffectiveDates', 'sampleEffectiveDateSources', 'sampleImportedDirSlugs', 'sharedSkillPackTablePresent',
  'storedTimelineRowsByPageIds',
  // Whether this role owns the schema tables (a catalog read; the import's guest lookup asks it).
  'ownsSchemaTables',
  // Sets transaction-local settings (the persistence identity and write context) and writes no row: the raw set_config statement it replaced was never a write to follow or compare.
  'setWriteContext',
  // Typed facade reads added with the Part 5 surface.
  'accessTokenLive',
  'computeFactFingerprints',
  'filterUnarchivedSourceIds',
  'lockActiveAccessTokens',
  'lockDreamMapConfigRow',
  'lockLegacyAccessTokens',
  'lockPurgeSource',
  'matchHeadStems',
  'matchSavedFacts',
  'nextLivePageAfter',
  'oauthClientHoldsAuthorization',
  'oauthClientLive',
  'pageHasFrontmatterKey',
  'planFactPurgeIds',
  'planFactPurgeTakes',
  'probeIdleWork',
  'purgeSubjectPageLive',
  'rankEntities',
  'relationExists',
  'scanExactBatch',
  'selectClaimableLaneHead',
  'selectClaimableWrite',
  'sweepJournalChunk',
  'wordLexemes',
]);
export type MemberKind = 'read_name' | 'raw' | 'reserved' | 'ignored' | 'schema' | 'mapped' | 'unmapped';

/** How the follow wrapper treats a member name (mirrored reads and transactions are decided before this). */
/**
 * Typed write members the write map does not cover yet (as on the main branch). Each one writes through its own statement, so a
 * write through it is unmapped: the wrapper publishes `invalid` (`unmapped_write:<member>`) and reconcile re-reads what
 * changed, as for any member outside the map. The set is exact (test/shadow-follow-producer.test.ts).
 */
export const UNMAPPED_WRITE_MEMBERS: ReadonlySet<string> = new Set([
  'recountMentionIndexStatus', 'insertAccessReadLogRows', 'pruneAccessReadLogRows',
  // C1 carry row 2c-4: the mention pass's status write.
  'writeMentionIndexStatus',
  // C1 journal k3: a fact withdrawal's chunk delete (trunk lists it here too).
  'deleteChunksForPages',
  // C1 journal k4: the forget reason note on the expired fact (trunk lists it here too).
  'appendFactForgetReason',
  // C1 session state (engine-sql/session-state.ts): session_context_state writes, unmapped on this branch (rust-engine/main maps
  // ageOutSessionState and capSessionStatePerClient to session_context_state).
  'upsertSessionState', 'writeCheckpointManifest', 'ageOutSessionState', 'capSessionStatePerClient',
  // part8-82: the evals' harness pause and restore write the brain row's enabled flag.
  'pauseManagedPersistence', 'restoreManagedPersistence',
  // Cut 8.1 extraction writes: no relation plan yet, so they invalidate like the rest of the list.
  'commitPageExtraction', 'clearPageExtractionState', 'writePageExtractionReceipt', 'upsertExtractRollupDay',
  // part7b-71a
  'upsertFactRelinkAttempt', 'deleteFactRelinkMemos',
  // part7b-71b
  'lockFactEmbeddingConfig',
  // part7b-72
  // part7b-7375
  'writeRepairCursor', 'deleteRepairCursor',
  // part7b-74
  // part7b-74-a1
  // part7b-74-a2
  // part7b-74-b
  // part7b-74-c1
  // part7b-74-c2
  // part7b-74-d
  'deleteOrphanedFenceHoldRow',
  // part7b-76
  // part8-83
  'advanceSourcePurgeEpoch', 'claimFilePage', 'insertReasonPurgeTombstones', 'registerFileRow', 'upsertCliFileRow',
  'upsertOpFileRow', 'upsertRawFileRow', 'upsertSyncFileRow', 'writeConnectorDbCursor', 'writeSourceSyncHeartbeat',
  'writeOpCheckpointRecord',
  // part8-87
  'acknowledgeSharedSkillDeliveryBatch', 'enrollSharedSkillMember', 'expireAllOauthCredentials', 'issueSharedSkillDeliveryBatch',
  'leaveSharedSkillMember', 'rebindSharedSkillMember',
  // part8-84
  'detachPageOrigin',
  // Track 2 preserves fail-closed invalidation for converted caller writes and transaction guards.
  // Part 8.6: the take grade cache, a calibration wave's undo, the nudge log and the take proposal queue write through their own statements.
  'claimTakeProposal', 'deleteTakeGrade', 'deleteTakeProposalTombstones', 'insertTakeGrade', 'insertTakeNudge', 'insertTakeProposal',
  'purgeTakeNudgesByWave', 'rejectTakeProposal', 'releaseTakeProposalClaim', 'revertWaveTakeResolutions', 'setTakeProposalPromotedRow',
  'supersedeStaleTakeProposals', 'unapplyWaveTakeGrades', 'writeOpCheckpointDoc',
  'clearConversationPageFacts', 'deleteConversationOutcomeRows', 'expireAndDetachFact', 'expireFactInPlace',
  'expireFactsByIds', 'installFactEmbeddings', 'linkConversationFact', 'lockPageById',
  'moveConversationSourceWindows', 'narrowConversationExpiredCopies', 'placeRelinkedFact', 'setFactSupersededBy',
  'stampConversationSourceWindows', 'updateFenceFactCells', 'adoptFactIntoFence', 'clearFenceHoldRows',
  'moveKeptFactRows', 'setRowTrustTier', 'replayPagePurges', 'restoreArchivedSource',
  // C1 carry 1c: the fence-append tier keeper restores the page's trust_tier and write_origin, beside setRowTrustTier.
  'restorePageTrust',
  'writeReasonPurgeTombstones', 'expireCapturedFacts', 'insertImpactLogRow', 'reattributeSessionFacts',
  'rehomeEntityFacts', 'replaceOpCheckpointAtVersion', 'restoreOntologyFact', 'retireSessionTakes',
  'deriveAccessReaders', 'rewriteTimelineRow',
  'settleFactsReconcile', 'lockReconcileRevision', 'selectFactsReconcileDrain',
  'expireFactsOfGonePages', 'lockSourceShared', 'lockAgentWritebackSetting',
  'linkSupersededFact', 'expireFactsByWithdrawal', 'setPurgeEffectData', 'lockApprovedFacts', 'expireApprovedFacts', 'replaceVersionChangeReasons',
  'supersedeDuplicateFacts', 'linkStruckDuplicateFacts', 'restoreExtractorFact', 'moveFactClaimDates', 'detachFenceRowFacts',
  'setTakeSupersededBy', 'pruneHoldingPageVersions', 'pruneInlineVersionsById', 'clearChunkEmbeddingsByIds', 'writeChunkInputHashes', 'insertConfigIfAbsent',
  // The chronicle ledger writes: the store chronicleStore returns writes through the engine itself, so the call is unmapped.
  'chronicleStore', 'upsertChronicleRow', 'reserveChronicleJudgeSlot', 'pruneChronicleReservations',
  // Part 6 writes retain fail-closed invalidation until a complete relation plan exists.
  'advanceSourceCommit',
  'backfillSearchVectors',
  'deleteVolunteerEventsOlderThan',
  'ensureFactsKeywordIndex',
  'insertVolunteerEvents',
  'lockAllSourceRows',
  'logChatUsage',
  'moveTwinRelationships',
  'recordHeldGenerationRow',
  'removeManualLinkTransitions',
  'renameSource',
  'replaceSearchVectorTriggerFunction',
  'setSourceChunkerVersion',
  'writeLinkRelationshipState',
  'writeManualLinkTransitions',
  'writeSourceUpstreamObservation',
  'insertFactPurge', 'insertTakePurge', 'upsertPagePurges', 'clearUnkeptChunkVectors', 'setProjectionChunkerVersion', 'deleteUnkeptChunks', 'clearChunkVectors', 'renewDeferredReplacementClaim', 'releaseDeferredReplacementClaim', 'queuePageProjectionJob', 'setPurgeProbeTimeout', 'vacuumPurgedTables', 'setPurgeVersionBody', 'redactVersionChangeReasons', 'abortPurgedStagings', 'deletePurgedStagingParts', 'deletePageViewDigests', 'deleteUnreferencedPurgedTexts', 'insertHoldingPagePurges', 'deletePurgeReviewQueue', 'deletePurgeReviewProposals', 'deletePurgeDecideProposals', 'deletePurgeTakeProposals', 'insertPurgeEffects', 'expireDerivedFacts', 'deactivateDerivedTakes', 'softDeleteDerivedPages', 'markNeedsRederive', 'declarePersistence', 'requireSynchronousCommit', 'shareLockWriteCredential', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim', 'lockWriteRequest', 'lockWriteRequestsById', 'compactTerminalIntent', 'completeWriteRow', 'insertPublicationEffects', 'renewWriteClaim', 'releaseUnpublishedClaim', 'deleteProjectionJob', 'renewEffectClaim', 'completeEffectRow', 'failEffectRow', 'lockEffectGuard', 'beginSnapshotRead', 'insertBeliefEvents', 'markBeliefCommits', 'endBeliefLifetime', 'bumpSourcePurgeEpoch', 'storeSegmentDerivationsIfLive', 'lockSourceRow', 'worktreeClaimStore', 'writerAdminStore', 'publicationJournalStore', 'addPersistenceCounters', 'deleteOpCheckpoint', 'deleteRewrittenSegmentDerivations', 'sealImportedPage', 'recordPageEmbeddingHold', 'openPageEmbeddingHold', 'reservePageEmbedding', 'settlePageEmbeddingReservation', 'lockEffectClaimRow', 'lockEmbeddingSwitch', 'installChunkEmbeddings', 'setEffectTransactionLimits', 'deleteOwnedLinks', 'rearmLinksEffects', 'insertTrustProposal', 'takePageEmbeddingLease', 'renewPageEmbeddingLease', 'releasePageEmbeddingLease', 'writeTrustScanCursor', 'insertCalibrationProfile', 'purgeCalibrationProfilesByWave', 'insertFactWithdrawal', 'upsertWriteGateReceipt', 'upsertPageWriteGateReceipt', 'upsertWriteGateHold',
  'insertFactPurge', 'insertTakePurge', 'upsertPagePurges', 'clearUnkeptChunkVectors', 'setProjectionChunkerVersion', 'deleteUnkeptChunks', 'clearChunkVectors', 'renewDeferredReplacementClaim', 'releaseDeferredReplacementClaim', 'queuePageProjectionJob', 'setPurgeProbeTimeout', 'vacuumPurgedTables', 'setPurgeVersionBody', 'redactVersionChangeReasons', 'abortPurgedStagings', 'deletePurgedStagingParts', 'deletePageViewDigests', 'deleteUnreferencedPurgedTexts', 'insertHoldingPagePurges', 'deletePurgeReviewQueue', 'deletePurgeReviewProposals', 'deletePurgeDecideProposals', 'deletePurgeTakeProposals', 'insertPurgeEffects', 'expireDerivedFacts', 'deactivateDerivedTakes', 'softDeleteDerivedPages', 'markNeedsRederive', 'declarePersistence', 'requireSynchronousCommit', 'shareLockWriteCredential', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim', 'lockWriteRequest', 'lockWriteRequestsById', 'compactTerminalIntent', 'completeWriteRow', 'insertPublicationEffects', 'renewWriteClaim', 'releaseUnpublishedClaim', 'deleteProjectionJob', 'renewEffectClaim', 'completeEffectRow', 'failEffectRow', 'lockEffectGuard', 'beginSnapshotRead', 'insertBeliefEvents', 'markBeliefCommits', 'endBeliefLifetime', 'bumpSourcePurgeEpoch', 'storeSegmentDerivationsIfLive', 'lockSourceRow', 'worktreeClaimStore', 'writerAdminStore', 'publicationJournalStore', 'addPersistenceCounters', 'deleteOpCheckpoint', 'deleteRewrittenSegmentDerivations', 'sealImportedPage', 'recordPageEmbeddingHold', 'openPageEmbeddingHold', 'reservePageEmbedding', 'settlePageEmbeddingReservation', 'lockEffectClaimRow', 'lockEmbeddingSwitch', 'installChunkEmbeddings', 'setEffectTransactionLimits', 'deleteOwnedLinks', 'rearmLinksEffects', 'insertTrustProposal', 'takePageEmbeddingLease', 'renewPageEmbeddingLease', 'releasePageEmbeddingLease', 'writeTrustScanCursor', 'insertCalibrationProfile', 'purgeCalibrationProfilesByWave', 'insertFactWithdrawal', 'upsertWriteGateReceipt', 'upsertPageWriteGateReceipt', 'upsertWriteGateHold',
  'insertFactPurge', 'insertTakePurge', 'upsertPagePurges', 'clearUnkeptChunkVectors', 'setProjectionChunkerVersion', 'deleteUnkeptChunks', 'clearChunkVectors', 'renewDeferredReplacementClaim', 'releaseDeferredReplacementClaim', 'queuePageProjectionJob', 'setPurgeProbeTimeout', 'vacuumPurgedTables', 'setPurgeVersionBody', 'redactVersionChangeReasons', 'abortPurgedStagings', 'deletePurgedStagingParts', 'deletePageViewDigests', 'deleteUnreferencedPurgedTexts', 'insertHoldingPagePurges', 'deletePurgeReviewQueue', 'deletePurgeReviewProposals', 'deletePurgeDecideProposals', 'deletePurgeTakeProposals', 'insertPurgeEffects', 'expireDerivedFacts', 'deactivateDerivedTakes', 'softDeleteDerivedPages', 'markNeedsRederive', 'declarePersistence', 'requireSynchronousCommit', 'shareLockWriteCredential', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim', 'lockWriteRequest', 'lockWriteRequestsById', 'compactTerminalIntent', 'completeWriteRow', 'insertPublicationEffects', 'renewWriteClaim', 'releaseUnpublishedClaim', 'deleteProjectionJob', 'renewEffectClaim', 'completeEffectRow', 'failEffectRow', 'lockEffectGuard', 'beginSnapshotRead', 'insertBeliefEvents', 'markBeliefCommits', 'endBeliefLifetime', 'bumpSourcePurgeEpoch', 'storeSegmentDerivationsIfLive', 'lockSourceRow', 'worktreeClaimStore', 'writerAdminStore', 'publicationJournalStore', 'addPersistenceCounters', 'deleteOpCheckpoint', 'deleteRewrittenSegmentDerivations', 'sealImportedPage', 'recordPageEmbeddingHold', 'openPageEmbeddingHold', 'reservePageEmbedding', 'settlePageEmbeddingReservation', 'lockEffectClaimRow', 'lockEmbeddingSwitch', 'installChunkEmbeddings', 'setEffectTransactionLimits', 'deleteOwnedLinks', 'rearmLinksEffects', 'insertTrustProposal', 'takePageEmbeddingLease', 'renewPageEmbeddingLease', 'releasePageEmbeddingLease', 'writeTrustScanCursor', 'insertCalibrationProfile', 'purgeCalibrationProfilesByWave', 'insertFactWithdrawal', 'upsertWriteGateReceipt', 'upsertPageWriteGateReceipt', 'upsertWriteGateHold',
  'lockEffectRow',
  // The remaining typed facade members can write but do not yet have a relation plan.
  'addAccessGroupMembers',
  'adjustGitHoldSummary',
  'advanceSyncCheckpoint',
  'appendOpCheckpointPaths',
  'applyAccessRuleChanges',
  'applyRetrievalRatings',
  'approveAccessPolicyRevision',
  'archiveSource',
  'blankPurgeCoreEditNotices',
  'cancelWriteRow',
  'chargeTransientInterruption',
  'claimHousekeepingTurn',
  'claimWakeForgets',
  'claimWakeWatch',
  'clearChangedTakeResolutions',
  'clearFenceCandidateParts',
  'clearOntologySlots',
  'clearQueryCache',
  'clearStalePageGateReceipts',
  'clearTieHeldGenerationRows',
  'activateGenerationRows', 'countGenerationAttempt', 'clearGenerationAttempts', 'bumpGenerationValve', 'scrubGenerationPageRows',
  'scrubGenerationTextRows', 'recordGenerationActivation', 'markGenerationActivated', 'settleGenerationMember',
  'completeHousekeepingTurn',
  'completeSyncedRefresh',
  'continueDerivationSweep',
  'convertLegacyAccessTokenGrant',
  'deleteAccessGroup',
  'deleteExpiredOauthCredentials',
  'deleteGitHoldRow',
  'deleteOAuthClient',
  'deleteOauthClientCodes',
  'deleteOauthClientTokens',
  'deleteOauthCode',
  'deleteOauthRefreshToken',
  'deleteOauthTokenByHash',
  'deleteOpCheckpointPaths',
  'deleteOriginHoldRows',
  'deletePageStagings',
  'deletePurgeOpenLoops',
  'deletePurgeTrustProposals',
  'deletePurgeWriteGateHolds',
  'deletePurgeWriteGateReceipts',
  'deletePurgedChunks',
  'deletePurgedFacts',
  'deletePurgedFeedbackRows',
  'deletePurgedNameStoreRows',
  'deletePurgedPageFacts',
  'deletePurgedPageFiles',
  'deletePurgedPageGateReceipts',
  'deletePurgedPageHolds',
  'deletePurgedPageTrustProposals',
  'deletePurgedSlugHolds',
  'deletePurgedSlugStoreRows',
  'deletePurgedTakes',
  'deleteRekeyLosers',
  'deleteSourceRecord',
  'deleteTakesByIds',
  'detachFenceFactRows',
  'endWakeWatches',
  'ensureAccessPolicyState',
  'ensureDreamMapConfigRow',
  'expireFactAtDate',
  'expireFactRows',
  'expireFactSuperseded',
  'expireFenceFacts',
  'expireStaleWriteClaims',
  'finishAccessRestamp',
  'forgetWakeCredential',
  'forgetWakeMember',
  'gitDurabilityStore',
  'groupPublishStore',
  'holdPageEmbedding',
  'insertAccessMember',
  'insertAccessPolicyRevision',
  'insertAccessToken',
  'insertCanonicalTimelineRows',
  'insertOauthClient',
  'insertOauthClientGrant',
  'insertOauthCode',
  'insertOpCheckpointIfAbsent',
  'insertPageFactPurges',
  'insertRemirrorEffects',
  'insertRetrievalEvents',
  'insertSource',
  'insertTopologyChange',
  'insertWithdrawalEffects',
  'insertWriteRequestGroup',
  'installSegmentedVectors',
  'lockAccessPolicy',
  'lockGenerationKey',
  'lockGitHoldSummary',
  'lockOauthClientName',
  'lockSourceForUpdate',
  'logMcpRequest',
  'markAccessRevisionsApplied',
  'markPurgeParksInactive',
  'moveFactWithdrawalSubject',
  'moveGuardedFenceRows',
  'openWakeWatch',
  'patchOauthClient',
  'persistOauthClientGrant',
  'persistenceUpkeepStore',
  'pruneOriginParkRecords',
  'pruneOwedPurgeRecords',
  'prunePurgeParkRecords',
  'queueWakeForget',
  'rechainBeliefPriorHash',
  'reclaimReleasedWrite',
  'recordConnectorSyncAttempt',
  'recordDerivationEdges',
  'recordDerivationPurgeRow',
  'recordOwedPurgeRows',
  'recordPurgeFailureRecord',
  'recordRenameAlias',
  'recordSearchTelemetry',
  'recordSyncConversion',
  'recordWakeTermsAcceptance',
  'redactPurgedBeliefKeys',
  'redactWriteRequestRow',
  'refreshFenceFactFields',
  'registerPurgeRedaction',
  'releasePurgeRedactionsForField',
  'releaseStaleOriginParkHolds',
  'releaseTerminalBytes',
  'removeAccessGroupMembers',
  'replaceAccessInvalidCoverage',
  'replaceGitHoldRow',
  'repointSupersededToKept',
  'requestGitHoldRetry',
  'restampAccessWindow',
  'restoreFactPreimage',
  'restorePageDeletedAt',
  'restorePageUpdatedAt',
  'revokeAccessToken',
  'revokeAccessTokensNamed',
  'revokeLocalWriterRow',
  'rewriteBeliefEventFields',
  'rotateLocalWriterRow',
  'runSyncStatement',
  'setAccessMemberDisabled',
  'setAccessMemberEmail',
  'setAccessMemberKind',
  'setAccessTokenReadSharedRevision',
  'setLocalStatementTimeout',
  'setMaterializingRevision',
  'setOauthClientReadSharedRevision',
  'setOauthClientTokenTtl',
  'setSegmentedVersionHash',
  'settleWakeForget',
  'settleWakeWatch',
  'softDeleteOauthClient',
  'splitManifestGeneration',
  'stampEffectClaim',
  'stampLaneHeadClaim',
  'stampVersionChangeReason',
  'stampWorktreeHeartbeats',
  'sweepPageTextsForClaims',
  'tombstoneAccessMember',
  'topologyStore',
  'touchAccessTokenLastUsed',
  'updatePageBodyForPurge',
  'upsertDerivedOriginPark',
  'upsertFenceCandidatePart',
  'upsertFenceTrendRunRecord',
  'writeAccessStoreConfig',
  'writeAccessTokenGrant',
  'writeAccessTokenPrivateGrant',
  'writeCredentialBinding',
  'writeCredentialReadsUnscoped',
  'writeDreamMapConfigRow',
  'writeFenceScanRecord',
  'writeFenceTakeResolutions',
  'writeGitHoldRow',
  'writeOpCheckpointKeys',
  'writeOpCheckpointRecords',
  'writeSyncAdmissionStamp',
  'writeSyncPassRow',
  'writerReleaseStore',

  'acquirePeoplePromotionLease', 'admitJob', 'advanceEffectRow', 'claimNotifierLease', 'releaseNotifierLease', 'insertPeoplePromotionReceipt', 'parkEffectRow', 'patchPeoplePromotionReceipt', 'pruneSatisfiedWantedMarkers', 'recordNotifierSyncerHost', 'releasePeoplePromotionLease', 'requeueEffectRow', 'retryBusyEffectRow', 'retryEffectRow', 'settleNoopEmbeddingRows',
]);

export function memberKind(name: string): MemberKind {
  if (name.startsWith('_')) return 'ignored';
  if (name === 'withReservedConnection') return 'reserved';
  if (RAW_MEMBERS.has(name)) return 'raw';
  if (IGNORED_MEMBERS.has(name)) return 'ignored';
  if (SCHEMA_MEMBERS.has(name)) return 'schema';
  if (Object.prototype.hasOwnProperty.call(WRITE_MAP, name)) return 'mapped';
  // A listed write stays unmapped even when its name starts like a read (`countGenerationAttempt`, `issue…` matches `is`).
  if (UNMAPPED_WRITE_MEMBERS.has(name)) return 'unmapped';
  if (READ_ONLY_MEMBERS.has(name) || (READ_PREFIX.test(name))) return 'read_name';
  return 'unmapped';
}
