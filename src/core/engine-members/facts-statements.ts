/**
 * The facts statements of BrainEngine: doctor, cycle, purge, withdrawal, relink, repair, trust and conversation members.
 * Declarations moved verbatim out of engine.ts; `BrainEngine` extends this interface, so the member set is unchanged.
 */
import type * as AccessGrantsSql from '../engine-sql/access-grants.ts';
import type { DurablePersistenceSettings } from '../engine-sql/persistence-declaration.ts';
import type * as FactsCycleSql from '../engine-sql/facts-cycle.ts';
import type * as FactsPurgePlanSql from '../engine-sql/facts-purge-plan.ts';
import type * as FactsPurgeSql from '../engine-sql/facts-purge.ts';
import type * as FactsRecallSql from '../engine-sql/facts-recall.ts';
import type * as FactsRepairSql from '../engine-sql/facts-repair.ts';
import type * as FactsTrustSql from '../engine-sql/facts-trust.ts';
import type { LocalWriterListRow } from '../engine-sql/persistence-state.ts';
import type * as ProjectionRebuildSql from '../engine-sql/projection-rebuild.ts';
import type * as OriginHoldsSql from '../engine-sql/origin-holds.ts';
import type * as RetentionPurgeSql from '../engine-sql/retention-purge.ts';
import type * as PagePurgeJournalSql from '../engine-sql/page-purge-journal.ts';
import type * as PagePurgeSql from '../engine-sql/page-purge.ts';
import type { PagePurgeTombstoneScope } from '../engine-sql/page-purge.ts';
import type * as PagePurgeSweepSql from '../engine-sql/page-purge-sweep.ts';
import type * as PurgeReceiptSql from '../engine-sql/purge-receipt.ts';
import type * as PurgeStoresSql from '../engine-sql/purge-stores.ts';
import type { DerivedOriginPark } from '../persistence/derived-origin-hold.ts';
import type { OriginRefInput } from '../engine-sql/label-door.ts';

export interface FactsStatementMembers {
  /** The live page's stored body, or null for no live page. `lock` takes the row lock (inside a transaction). */
  readLiveStoredBody(sourceId: string, slug: string, lock?: boolean): Promise<FactsCycleSql.StoredBodyRow | null>;

  // Facts statements, purge, withdrawal, relink and fence repair (engine-sql/facts-purge.ts). Each runs the statement its caller ran through executeRaw.

  countFactFingerprintLeftovers(sourceId: string, factHash: string, visibility: string, subject: string): Promise<number>;
  loadPurgeTarget(id: number, sourceId: string): Promise<FactsPurgeSql.PurgeTargetRow | null>;
  listSingleFactMetadata(opts: { sourceId: string; ids: number[]; remoteFloor: boolean }): Promise<FactsPurgeSql.SingleFactMetadataRow[]>;
  /** Stores a fact purge tombstone; false when the same (source, visibility, subject, fingerprint) one exists. */
  insertFactPurge(row: FactsPurgeSql.FactPurgeInsert): Promise<boolean>;
  /** The one writer of take purge tombstones: stores one for `claimHash`, or one per distinct take claim of the page for `pageId`, under the subject; false when none was new (each exists, or the page has no takes). Write; run it in the purge transaction. */
  /** Stores a take purge tombstone; false when the same (source, subject, fingerprint) one exists. */
  insertTakePurge(row: FactsPurgeSql.TakePurgeInsert): Promise<boolean>;
  /** One hop of the derivation walk: the rows a `derivation_inputs` edge derives from a frontier row, distinct, by (table, id), at most `limit`. */
  listDerivedRows(frontier: ReadonlyArray<{ table: string; id: string }>, limit: number): Promise<Array<{ derived_table: string; derived_id: string }>>;
  /** Records a page purge's content-hash tombstones under the slug; a hash already tombstoned takes the new slug, request and time. Write; run it in the purge transaction. */
  upsertPagePurges(row: FactsPurgeSql.PagePurgeUpsert): Promise<void>;
  /** The slug's Git effects that carry a commit line or trailers, in id order, locked for the strip. Reads persistence_effects. */
  listPageGitEffectsForStrip(sourceId: string, slug: string): Promise<FactsPurgeSql.PurgeGitEffectRow[]>;
  /** The change reasons the page's versions and its requests (intent and outcome) recorded, each once, null included. Reads page_versions and persistence_requests. */
  listPageChangeReasons(sourceId: string, slug: string, pageId: number): Promise<Array<{ reason: string | null }>>;
  /** The slug's requests whose intent or outcome records a reason, oldest first (10000 at most). Reads persistence_requests. */
  listRequestsRecordingReasons(sourceId: string, slug: string): Promise<FactsPurgeSql.IntentRedactionTarget[]>;
  /** The source's live pages stored in segments, in id order, `limit` of them. Reads pages. */
  listSegmentedPageBodies(sourceId: string, limit: number): Promise<Array<{ page_id: number; slug: string; generation: null; version_id: null }>>;
  /** The source's retained versions stored in segments, in id order, `limit` of them. Reads page_versions and pages. */
  listSegmentedVersionBodies(sourceId: string, limit: number): Promise<Array<{ page_id: number; slug: string; generation: number; version_id: number }>>;
  /** Bounds the statements of the transaction it runs in to `ms` milliseconds (set_config, local). */
  setPurgeProbeTimeout(ms: number): Promise<void>;
  /** One batch of stored derivation results after the cursor (page, pipeline, occurrence): the rows scanned, the claim candidates, those a sweep covers and holds the claim, and those it does not, and the last key. Reads page_segment_derivations and pages. */
  probePurgeDerivations(sourceId: string, needles: string[], pageIds: number[], patterns: string[], cursor: FactsPurgeSql.DerivationKey | null, rows: number): Promise<FactsPurgeSql.PurgeDerivationProbeRow>;
  /** The next 1000 belief events of the source after id `after` with a recorded value, in id order. Reads belief_events. */
  listBeliefEventsForPurgeProbe(sourceId: string, after: number): Promise<Array<{ id: number; subject_kind: string; subject_key: string; value: unknown }>>;
  /** The next 1000 live facts of the source after id `after` that have a context, in id order. Reads facts. */
  listFactContextsForPurgeProbe(sourceId: string, after: number): Promise<Array<{ id: number; context: string }>>;
  /** The distinct relative file paths (64 at most) of the pages and their versions, none absolute or climbing out. Reads pages and page_versions. */
  listPageSourcePathsForPurge(pageIds: number[]): Promise<Array<{ source_path: string }>>;
  /** The five same-model facts of the source nearest to the embedding, each with whether it contains the claim. Reads facts. */
  listNearestFactsForPurge(embedding: string, sourceId: string, model: string, fact: string): Promise<Array<{ id: number; similarity: number; contains_claim: boolean }>>;
  /** The source's live atom and dream pages that no derivation edge explains. Reads pages and derivation_inputs. */
  countLegacyDerivedPages(sourceId: string): Promise<number>;
  /** Compacts the tables a purge touches (query_cache too when asked); rejects when the VACUUM fails. PGLite only: Postgres leaves it to the operator. */
  vacuumPurgedTables(withQueryCache: boolean): Promise<void>;
  /** The first 20 slugs, in order, of the source's live pages whose text in the store states one of the lowered needles. Reads the store and pages. */
  listPageProseHits(store: FactsPurgeSql.PageProseStore, sourceId: string, loweredNeedles: string[]): Promise<Array<{ slug: string }>>;
  /** The source's checkout path as the page purge receipt reads it, null for none. Reads sources. */
  readPurgeReceiptSourcePath(sourceId: string): Promise<string | null>;
  /** How many tombstones the page purge left for the slug. Reads page_purges. */
  countPagePurgeTombstones(sourceId: string, slug: string): Promise<number>;
  // The reads and tombstone edits of a page purge (engine-sql/page-purge.ts; persistence/page-purge.ts). A page's facts are the
  // facts filed on it and those extracted from it and filed on none; outcome markers are never claims.
  /** The page's first 1000 facts by id (outcome markers included; the caller drops them): the journal sweep's claims. Reads facts. */
  listPurgeClaimFacts(sourceId: string, slug: string): Promise<PagePurgeSql.PurgeClaimFactRow[]>;
  /** The page's first 1000 takes by id. Reads takes. */
  listPurgeClaimTakes(pageId: number): Promise<PagePurgeSql.PurgeClaimTakeRow[]>;
  /** Every claim of the page, once each in text order: its facts (outcome markers apart) and its takes, unbounded. Reads facts and takes. */
  listPurgeSegmentClaims(sourceId: string, slug: string, pageId: number): Promise<string[]>;
  /** The queued purges (`delete_page`, `intent.purge` true) of the source after `afterSequence`, by sequence, up to `limit`, each with the page id at its slug (null for none). Reads persistence_requests and pages. */
  listQueuedPagePurges(sourceId: string, afterSequence: string, limit: number): Promise<PagePurgeSql.QueuedPagePurgeRow[]>;
  /** The slug of the belief stream of every link to or from the page (the origin page's when the link has one), once each, sorted. Reads links and pages. */
  listPageLinkStreams(sourceId: string, pageId: number): Promise<string[]>;
  /** The page purge's fact tombstones: one per distinct claim of the page's facts, outcome markers apart (`ON CONFLICT DO NOTHING`). Writes fact_purges; run it in the purge transaction. */
  insertPageFactPurges(sourceId: string, slug: string, requestId: string, actor: string): Promise<void>;
  /** The page's newest 1000 saved versions, newest first, with the columns that give each body its import hash. Reads page_versions. */
  listPageVersionBodiesForPurge(pageId: number): Promise<PagePurgeSql.PageVersionPurgeRow[]>;
  /** The page's stored content hash and body generation, null when no page has the id. Reads pages. */
  readPurgePageBody(pageId: number): Promise<PagePurgeSql.PurgePageBodyRow | null>;
  /** Each distinct claim of the page that is not an outcome marker (fingerprint, visibility, subject), sorted. Reads facts. */
  listPageMirrorFacts(sourceId: string, slug: string): Promise<PagePurgeSql.PageMirrorFactRow[]>;
  /** The fingerprint of each distinct take claim of the page, sorted. Reads takes. */
  listPageMirrorTakeHashes(pageId: number): Promise<string[]>;
  /** How many chunks, versions, takes and timeline entries the page has: what its hard delete removes by cascade. Reads content_chunks, page_versions, takes and timeline_entries. */
  countPageCascadeRows(pageId: number): Promise<PagePurgeSql.PageCascadeCounts>;
  /** The distinct source paths of the page's saved versions, up to 64, sorted. Reads page_versions. */
  listPageVersionSourcePaths(pageId: number): Promise<string[]>;
  /** The source's page tombstones (content hash, slug), newest first, up to `limit`. Reads page_purges. */
  listPagePurgeTombstones(sourceId: string, limit: number): Promise<Array<{ content_hash: string; slug: string }>>;
  /** The page tombstones of one source, or of every source for null, newest first, up to `limit`. Reads page_purges. */
  listPagePurgeRows(sourceId: string | null, limit: number): Promise<PagePurgeSql.PagePurgeListRow[]>;
  /** Removes the source's page tombstones under the slug; each one's request id (null for none). Writes page_purges; run it in a transaction that holds `lockSourceRow`. */
  deletePagePurgeTombstones(sourceId: string, slug: string, scope?: PagePurgeTombstoneScope): Promise<Array<string | null>>;
  /** Removes the source's fact tombstones of these purge requests; how many. Writes fact_purges. */
  deleteFactPurgesByRequests(sourceId: string, requestIds: readonly string[]): Promise<number>;
  /** Removes the source's take tombstones of these purge requests; how many. Writes take_purges. */
  deleteTakePurgesByRequests(sourceId: string, requestIds: readonly string[]): Promise<number>;
  // The deletes and reads of a page purge's sweep and of its segment storage (engine-sql/page-purge-sweep.ts; persistence/page-purge.ts).
  /** The trust proposals that name the page, one of its facts or one of its takes as target or related row; how many. Writes trust_proposals; run it in the purge transaction. */
  deletePurgedPageTrustProposals(sourceId: string, pageId: number, factIds: number[], takeIds: number[]): Promise<number>;
  /** The page's held writes (every hold of the slug in the source); their ids as text, in id order. Writes write_gate_holds; run it in the purge transaction. */
  deletePurgedPageHolds(sourceId: string, slug: string, pageId?: number | null): Promise<string[]>;
  /** The gate receipts that name the page, one of its facts or takes, or one of its held writes (`holdIds`, as text); how many. Writes write_gate_receipts; run it in the purge transaction. */
  deletePurgedPageGateReceipts(pageId: number, factIds: number[], takeIds: number[], holdIds: string[]): Promise<number>;
  /** The page's facts (filed on it or extracted from it and filed on none); how many. Writes facts; run it in the purge transaction. */
  deletePurgedPageFacts(sourceId: string, slug: string): Promise<number>;
  /** The page's file records (attached to it, or detached and still naming its slug in the source or in none); their storage paths, sorted. Writes files; run it in the purge transaction. */
  deletePurgedPageFiles(sourceId: string, slug: string, pageId: number): Promise<string[]>;
  /** The add_timeline_entry receipts of the slugs (and, with `withDiffs`, their edit_page receipts) after a sequence, by sequence, up to `limit`. Reads persistence_requests. */
  listPageTimelineReceipts(sourceId: string, slugs: readonly string[], limit: number, after: string, withDiffs: boolean): Promise<PagePurgeSweepSql.PageTimelineReceiptRow[]>;
  /** The sha256 (hex) of every text the page's manifest names or its stagings recorded in the source, once each, sorted. Reads page_body_manifest, page_body_stagings and page_body_staging_texts. */
  listPageSegmentShas(sourceId: string, slug: string, pageId: number): Promise<string[]>;
  /** How many manifest rows the page has, staged rows included. Reads page_body_manifest. */
  countPageManifestRows(pageId: number): Promise<number>;
  /** The source's stagings of the slug or of the page, with the texts and parts they recorded; how many stagings. Writes page_body_stagings; run it in the purge transaction. */
  deletePageStagings(sourceId: string, slug: string, pageId: number): Promise<number>;
  /** The source's segment texts among `shas` (hex) that no manifest row names and no live staging recorded; how many. Writes page_segment_texts; run it in the purge transaction. */
  deletePageSegmentTexts(sourceId: string, shas: readonly string[]): Promise<number>;
  /** One claim-sweep statement (#9743): the unreferenced texts of the source after `cursor` (a sha256 as hex) in sha order, `chunkBytes` of them at most, and those that hold a claim form deleted. Writes page_segment_texts; run it in the purge transaction. */
  sweepPageTextsForClaims(sourceId: string, cursor: string, forms: readonly string[], chunkBytes: number): Promise<PagePurgeSweepSql.ClaimTextSweep>;
  // The journal statements of a page purge's sweep and intent redaction (engine-sql/page-purge-journal.ts; persistence/intent-redaction.ts).
  /** The source's requests under one of the slugs that are not compacted and still hold an intent, with a sequence past `after`, in sequence order, up to `limit`. Reads persistence_requests. */
  listRequestsForSlugs(sourceId: string, slugs: readonly string[], limit: number, after: string): Promise<PagePurgeJournalSql.SlugRequestRow[]>;
  /** The source's highest request sequence as text; null when it has no request. Reads persistence_requests. */
  readJournalCeiling(sourceId: string): Promise<string | null>;
  /** One chunk of the journal sweep: the source's requests in a sequence range, of which the ones that carry a needle (lowercased intent, outcome, error detail or error message) or are still pending come back. Reads persistence_requests. */
  sweepJournalChunk(q: PagePurgeJournalSql.JournalChunkQuery): Promise<PagePurgeJournalSql.JournalSweepChunk>;
  /** The bytes a request's effect rows hold on its receipt; 0 when it has none. Reads persistence_effects. */
  readEffectBytes(requestId: string): Promise<number>;
  /** Redacts one request row: intent and error message removed, marked compacted, its terminal reservation, outcome and error detail replaced. Writes persistence_requests; run it in the purge transaction. */
  redactWriteRequestRow(redaction: PagePurgeJournalSql.RequestRedaction): Promise<void>;
  /** Lowers a counter's terminal bytes by `bytes`, never below zero. Writes persistence_counters; run it in the purge transaction. */
  releaseTerminalBytes(key: string, bytes: number): Promise<void>;
  // The scrubs of a page purge's retrieval stores, name stores and query cache (engine-sql/purge-stores.ts).
  /** Deletes the retrieval rows (events, link events, ratings, weights) that name any of `slugs` in the source and strips them from the eval candidates that cover it; rows per store. Writes those stores; run it in the purge transaction. */
  deletePurgedFeedbackRows(sourceId: string, slugs: readonly string[]): Promise<PurgeStoresSql.PurgedFeedbackRows>;
  /** Deletes the volunteer log rows and gazetteer entries of `slugs` in the source; rows per store. Writes both; run it in the purge transaction. */
  deletePurgedNameStoreRows(sourceId: string, slugs: readonly string[]): Promise<PurgeStoresSql.PurgedNameStoreRows>;
  /** Empties the query cache; the rows removed, or null when the brain has no such table. Writes query_cache; run it in the purge transaction. */
  clearQueryCache(sourceId?: string): Promise<number | null>;
  // The reads a page purge's receipt and verification make on the brain's own tables (engine-sql/purge-receipt.ts).
  /** Whether `table` resolves as a relation on the connection's search path (to_regclass). Reads the catalog. */
  relationExists(table: string): Promise<boolean>;
  /** The state of a purge request's derivation sweep, null once its record is gone. Reads page_segment_derivation_purges. */
  readDerivationPurgeState(requestId: string): Promise<PurgeReceiptSql.DerivationPurgeState | null>;
  /** Records a fact purge's derivation sweep in the purge's transaction (the claim forms, the pages it rewrote); a second record of the same request is a no-op. Writes page_segment_derivation_purges. */
  recordDerivationPurgeRow(row: PurgeReceiptSql.DerivationPurgeRecord): Promise<void>;
  /** The claims' normalized, folded forms a fact purge's derivation probe and sweep search for: distinct, sorted, none empty (page-body/segment-derive.ts derivationNeedles). Reads no table. */
  listDerivationClaimForms(claims: readonly string[]): Promise<string[]>;
  // The parks and owed-purge records of a derived-origin purge (engine-sql/origin-holds.ts).
  /** The pages among `ids` that are privacy origins (an atom, or a page the privacy rules hide), by id; unless `recheckParked`, the ones an origin park holds are left out. Read the alias-honoring setting first (readHonorAliases). Reads pages and op_checkpoints. */
  listPurgeOrigins(ids: readonly number[], recheckParked: boolean): Promise<OriginRefInput[]>;
  /** Writes the park of a page; one that held an owner's purge keeps it when the new park names none. Writes op_checkpoints; run it in the purge transaction. */
  upsertDerivedOriginPark(pageId: number, park: DerivedOriginPark): Promise<void>;
  /** Records the owner's purge owed for a tombstone and binds the park that holds the request to it; rows written per record. Writes op_checkpoints; run it in the purge transaction. */
  recordOwedPurgeRows(pageId: number, requestId: string): Promise<OriginHoldsSql.OwedPurgeRows>;
  /** Removes the park or owed-purge records of these pages; how many. Writes op_checkpoints; run it in the purge transaction. */
  deleteOriginHoldRows(op: 'derived-origin-park' | 'owed-page-purge', pageIds: readonly number[]): Promise<number>;
  // The retention purge's bookkeeping (engine-sql/retention-purge.ts): op_checkpoints parks and records, the carry's origin read, the candidate selection.
  /** Drops the owner purge a park of `op` holds once its page's tombstone is not the one recorded. Writes op_checkpoints. */
  releaseStaleOriginParkHolds(op: string): Promise<void>;
  /** The owed-purge records of `op` whose tombstone still exists as recorded, by fingerprint. Reads op_checkpoints and pages. */
  listOwedPurgeRecords(op: string): Promise<Array<{ owed: RetentionPurgeSql.OwedPurgeRecord | string }>>;
  /** Drops the owed-purge records of `op` whose tombstone changed. Writes op_checkpoints. */
  pruneOwedPurgeRecords(op: string): Promise<void>;
  /** Drops the parks of `op` whose page is no tombstone. Writes op_checkpoints. */
  pruneOriginParkRecords(op: string): Promise<void>;
  /** Drops the failure records of `op` whose tombstone changed. Writes op_checkpoints. */
  prunePurgeParkRecords(op: string): Promise<void>;
  /** Records one more failure of a tombstone. Writes op_checkpoints. */
  recordPurgeFailureRecord(row: RetentionPurgeSql.PurgeFailureRow): Promise<void>;
  /** Removes one failure record. Writes op_checkpoints. */
  deletePurgeParkRecord(op: string, key: string): Promise<void>;
  /** Marks the failure records of a source whose writer is not active. Writes op_checkpoints. */
  markPurgeParksInactive(op: string, sourceId: string): Promise<void>;
  /** Drops the marked failure records of a source whose writer is active again; how many. Writes op_checkpoints. */
  dropRearmedPurgeParks(op: string, sourceId: string): Promise<number>;
  /** The parked origins a manual purge's preview counts as released, under the purge's other holds. Reads pages and op_checkpoints. */
  listReleasedPurgeOrigins(release: readonly number[], excludeIds: readonly number[], hours: string): Promise<RetentionPurgeSql.ReleasedPurgeOrigin[]>;
  /** The managed purge's candidates under every hold, oldest tombstone first. Reads pages, sources and op_checkpoints. */
  listManagedPurgeCandidates(hours: string, release: readonly number[], hold: readonly number[]): Promise<RetentionPurgeSql.ManagedPurgeCandidate[]>;
  /** The soft-deleted privacy origins expired past `hours`, by id. Read the alias-honoring setting first. Reads pages. */
  listExpiringOriginPages(hours: string): Promise<RetentionPurgeSql.ExpiringOrigin[]>;
  /** The concept tombstones whose re-derive mark is open at their delete (purge-deleted.ts readRederiveHeldConcepts). */
  listRederiveHeldConceptIds(): Promise<number[]>;
  /** Every tombstone expired past `hours` (purge-deleted.ts purgeExpired, the `only` filter's read). */
  listExpiredPages(hours: string): Promise<RetentionPurgeSql.ExpiredPage[]>;
  /** The ids of every tombstone expired past `hours` (purge-deleted.ts purgeExpired, the in-purge recheck's read). */
  listExpiredPageIds(hours: string): Promise<number[]>;
  /** The owed pages among `ids` expired past `hours` under every page hold, oldest first (purge-deleted.ts purgeOwedPages). */
  listOwedExpiredPages(ids: readonly number[], hours: string): Promise<RetentionPurgeSql.ExpiredPage[]>;
  /** The newest delete_page request of the source with this request id, null for none. Reads persistence_requests. */
  readDeletePageRequest(sourceId: string, requestId: string): Promise<FactsPurgeSql.DeletePageRequestRow | null>;
  /** The request's effects in kind order, each with whether any target is parked. Reads persistence_effects. */
  listPurgeEffects(requestId: string): Promise<Array<{ kind: string; state: string; error_code: string | null; parked: boolean }>>;
  /** The facts and takes that still carry the purged claim's fingerprint under the subject (`*` for any), outcome markers apart. Reads facts and takes. */
  countPurgeFingerprintResidue(sourceId: string, factHash: string, subject: string): Promise<{ facts: number; takes: number }>;
  /** How many saved versions of the source's pages carry the claim in their text, title, metadata or segments, or quote it in their change reason (`needle` lowered, `escaped` its JSON form, `reason` the folded reason form). Reads page_versions, pages, page_body_manifest and page_segment_texts. */
  countPurgeVersionsCarryingClaim(sourceId: string, needle: string, escaped: string, reason: string): Promise<number>;
  /** How many review queue, review proposal and decide proposal rows of the source name the facts (`refs` are the ids as text). Reads decide_review_queue, decide_review_proposals and decide_proposals. */
  countPurgeReviewRows(sourceId: string, refs: string[], factIds: number[]): Promise<FactsPurgeSql.PurgeReviewCounts>;
  /** The distinct belief stream slugs (holding page, else entity) of the facts. Reads facts; run it in the purge transaction. */
  listPurgeStreamSlugs(factIds: number[]): Promise<string[]>;
  /** One unfinished write or withdrawal mirror (not the request `ownRequest`) on one of the pages, null for none. Reads persistence_requests and persistence_effects. */
  findPurgeBlockedPublication(sourceId: string, slugs: string[], ownRequest: string): Promise<FactsPurgeSql.PurgeBlockedPublication | null>;
  /** Stores a saved version's two body parts after the purge edit (a null timeline stays null). Writes page_versions; run it in the purge transaction. */
  setPurgeVersionBody(versionId: number, compiled: string, timeline: string | null): Promise<void>;
  /** Overwrites the change reason of every saved version of the source's pages that quotes the claim (lowered plain form or folded reason form) with `[purged]`; the ids redacted. Writes page_versions. */
  redactVersionChangeReasons(sourceId: string, needle: string, reasonNeedle: string): Promise<number[]>;
  /** The next 5000 segmented saved versions of the source after id `after` that belong to one of the pages or whose generation holds the lowered claim, in id order. Reads page_versions, pages, page_body_manifest and page_segment_texts. */
  listSegmentedVersionsForPurge(sourceId: string, needle: string, pageIds: number[], after: number): Promise<FactsPurgeSql.SegmentedVersionRow[]>;
  /** Aborts the uncommitted stagings with these ids; the page ids they belonged to (none for a staging with no page). Writes page_body_stagings; run it in the purge transaction. */
  abortPurgedStagings(stagingIds: string[]): Promise<number[]>;
  /** Deletes the upload parts of these stagings; how many. Writes page_body_staging_parts; run it in the purge transaction. */
  deletePurgedStagingParts(stagingIds: string[]): Promise<number>;
  /** Deletes the cached read-view digests of these pages. Writes page_view_digests; run it in the purge transaction. */
  deletePageViewDigests(pageIds: number[]): Promise<void>;
  /** Deletes the source's segment texts that no manifest row references and that were replaced by the purge (`replaced` are their sha256 digests) or hold the claim, plain or as a fence cell stores it; how many. Writes page_segment_texts; run it in the purge transaction. */
  deleteUnreferencedPurgedTexts(sourceId: string, replaced: Uint8Array[], claim: string): Promise<number>;
  /** Stores a purge tombstone for each holding page that holds one of the facts about an entity with no page of its own, none twice. Writes fact_purges; run it in the purge transaction. */
  insertHoldingPagePurges(sourceId: string, visibility: string, factHash: string, requestId: string, actor: string, reason: string | null, factIds: number[]): Promise<void>;
  /** Deletes the source's review queue rows naming one of the facts (`refs` are the ids as text); how many. Writes decide_review_queue; run it in the purge transaction. */
  deletePurgeReviewQueue(sourceId: string, refs: string[]): Promise<number>;
  /** Deletes the source's review proposals naming one of the facts (`refs` are the ids as text); how many. Writes decide_review_proposals; run it in the purge transaction. */
  deletePurgeReviewProposals(sourceId: string, refs: string[]): Promise<number>;
  /** Deletes the source's decide proposals that supersede or are superseded by one of the facts; how many. Writes decide_proposals; run it in the purge transaction. */
  deletePurgeDecideProposals(sourceId: string, factIds: number[]): Promise<number>;
  /** Deletes the source's take proposals whose claim text has the fingerprint; how many. Writes take_proposals; run it in the purge transaction. */
  deletePurgeTakeProposals(sourceId: string, factHash: string): Promise<number>;
  /** The id, slug and knowledge revision of the source's pages with these ids, in slug order. Reads pages. */
  listPurgedPageRevisions(sourceId: string, pageIds: number[]): Promise<FactsPurgeSql.PurgedPageRevision[]>;
  /** Queues the withdrawal-mirror, git and embedding effects of the purge request under the source's current incarnation and worktree binding, none twice; `data` is the effect payload. Writes persistence_effects; run it in the purge transaction. */
  insertPurgeEffects(requestId: string, sourceId: string, data: unknown): Promise<void>;
  /** The source's unfinished write requests that publish one of `stagingIds`, by sequence. */
  listRequestsHoldingStagings(sourceId: string, stagingIds: readonly string[]): Promise<FactsPurgePlanSql.PurgeRequestTarget[]>;
  /** The rows a purge verification probe finds, at most `rows + 1`. */
  countPurgeProbe(probe: FactsPurgePlanSql.PurgeProbe, rows: number): Promise<number>;
  /** The first 20 rows a named or effect-payload purge probe lists (link, timeline and raw data rows, or effects, still carrying the claim). */
  listPurgeProbeItems(probe: FactsPurgePlanSql.PurgeProbe & { kind: 'named' }): Promise<string[]>;

  // A projection rebuild's queue, keep-plan and seal statements (engine-sql/projection-rebuild.ts). Each runs the statement its caller ran through executeRaw.
  /** The queue rows of live inline pages of active sources, filtered, in walk order (updated_at, incarnation, slug in the C collation), at most `limit`. */
  listQueuedPageProjections(filter: ProjectionRebuildSql.QueuedProjectionFilter): Promise<ProjectionRebuildSql.QueuedPageProjection[]>;
  /** The reason of the queue row `key`, or null when it is no longer queued. */
  readProjectionJobReason(key: ProjectionRebuildSql.ProjectionJobKey): Promise<string | null>;
  /** Each chunk of the page with its recorded embedding input and whether its vector in `column` is current under `provenanceModel`. */
  readChunkKeepState(pageId: number, provenanceModel: string | null, column: ProjectionRebuildSql.KeepColumn): Promise<ProjectionRebuildSql.ChunkKeepState[]>;
  /** Clears and marks pending the vector in `column` of each chunk of the page that is of another model, embedded from other text, or not in `currentIds`. */
  clearUnkeptChunkVectors(pageId: number, provenanceModel: string | null, column: ProjectionRebuildSql.KeepColumn, currentIds: readonly number[]): Promise<void>;
  /** Stamps the chunker version a sealed projection was built with on the page. */
  setProjectionChunkerVersion(sourceId: string, slug: string, version: number): Promise<void>;
  /** Whether a queue row of a live inline page (with `media`, or a sealable image) is queued and not marked failed. */
  hasDrainableProjectionJob(opts?: { media?: boolean }): Promise<boolean>;
  /** The page's chunk rows as (id, index) pairs, hashed: an opaque value two reads of one engine compare. */
  readChunkRowsFingerprint(pageId: number): Promise<string>;
  /** Deletes each chunk row of the page whose id is not in `keptIds`. */
  deleteUnkeptChunks(pageId: number, keptIds: readonly number[]): Promise<void>;
  /** The ids, in chunk order, of the page's chunks holding a vector in `column` of another model, embedded from other text, or not in `currentIds`. */
  listStaleChunkVectors(pageId: number, provenanceModel: string | null, column: ProjectionRebuildSql.KeepColumn, currentIds: readonly number[]): Promise<number[]>;
  /** Clears and marks pending the vector in `column` of the page's chunks `ids`. */
  clearChunkVectors(pageId: number, column: ProjectionRebuildSql.KeepColumn, ids: readonly number[]): Promise<void>;
  /** How many of the page's text chunks have no vector in `column`, and their characters (a re-seal's embedding work). */
  countPendingTextChunks(pageId: number, column: ProjectionRebuildSql.KeepColumn): Promise<{ chunks: number; chars: number }>;
  /** The resident's window probe: each candidate's source and live page, at its index `i`, looked up by key. */
  probeProjectionWindowCandidates(candidates: readonly ProjectionRebuildSql.ProjectionWindowCandidate[]): Promise<ProjectionRebuildSql.ProjectionWindowProbe[]>;
  /** The live page's id, knowledge revision and whether its text projection is sealed at it; null when the page is gone. */
  readProjectionHead(sourceId: string, slug: string): Promise<ProjectionRebuildSql.ProjectionHead | null>;
  /** Whether another continuation's live claim (not `claim`) holds the page's deferred chunk replacement at `revision`. */
  isDeferredReplacementHeld(sourceId: string, slug: string, revision: string, claim: string): Promise<boolean>;
  /** Gives the job still queued at `job.revision` the reason `claim` at now. */
  renewDeferredReplacementClaim(job: ProjectionRebuildSql.ProjectionJobKey, claim: string): Promise<void>;
  /** Hands a continuation's claim back: every job of `slug` whose reason is still `claim` gets the deferred replacement reason, its time unchanged. */
  releaseDeferredReplacementClaim(slug: string, claim: string): Promise<void>;
  /** The rows a media drain takes, images last, then pages answered from their pre-upgrade index, oldest first, at most `limit`. */
  listProjectionDrainPreview(limit: number): Promise<ProjectionRebuildSql.ProjectionDrainPreviewRow[]>;
  /** The image seal's window: queue rows after `after` (incarnation, slug in the C collation), at most `limit`, each with whether its page is a sealable image at the row's revision. */
  listImageSealWindow(after: { sourceIncarnation: string; slug: string }, limit: number, notAfter?: string): Promise<ProjectionRebuildSql.ImageSealCandidate[]>;
  /** The pages of a seal group still live at their queued revision and still sealable images of an active source. */
  readImageSealPages(rows: ReadonlyArray<{ source_id: string; slug: string; revision: string }>): Promise<ProjectionRebuildSql.ImageSealPage[]>;
  /** The live chunks of `pageIds` holding a vector in `column`, each with whether it is its text's and of `provenanceModel`. */
  listImageSealChunks(pageIds: readonly number[], column: ProjectionRebuildSql.KeepColumn, provenanceModel: string | null): Promise<ProjectionRebuildSql.ImageSealChunk[]>;
  /** Clears and marks pending the vector in `column` of the chunks `chunks`. */
  clearImageSealVectors(column: ProjectionRebuildSql.KeepColumn, chunks: ReadonlyArray<{ id: number; page_id: number }>): Promise<void>;
  /** Seals each page still at its revision; one row per sealed page, with whether a live chunk holds a visual vector. */
  sealImagePages(pages: ReadonlyArray<{ id: number; revision: string }>): Promise<Array<{ has_visual: boolean }>>;
  /** Whether a queue row of any reason names a live inline page (with `media`, or a sealable image) or a live segmented page of an active source. */
  hasQueuedProjectionWork(opts?: { media?: boolean }): Promise<boolean>;
  /** The planner's estimate of the pages table's rows (0 before statistics, and on an engine without planner statistics). */
  readPagesRowEstimate(): Promise<number>;
  /** The drain's run start: the database clock as `now()::text`. */
  readDrainRunStart(): Promise<string>;
  /** Whether the database clock is past `runStart`. */
  isDrainClockPast(runStart: string): Promise<boolean>;
  /** Queues the live page at its knowledge revision with `reason` at now, or moves its queued row there. */
  queuePageProjectionJob(sourceId: string, slug: string, reason: string): Promise<void>;
  /** The stored provenance (`facts.source`) of these facts of the source. */
  listFactProvenance(sourceId: string, ids: number[]): Promise<Array<{ id: number | string; source: string | null }>>;
  /** Whether the page is a live segmented page. */
  hasSegmentedPage(sourceId: string, slug: string): Promise<boolean>;
  /** Moves the job still queued at `job.revision` to `revision` at now. */
  rekeyProjectionJob(job: ProjectionRebuildSql.ProjectionJobKey, revision: string): Promise<void>;
  /** Moves the time of the job still queued at `job.revision` to now; with `requeue`, its reason becomes canonical_change. */
  stampDeferredProjectionJob(job: ProjectionRebuildSql.ProjectionJobKey, requeue: boolean): Promise<void>;
  /** Moves the time of the job still queued at `job.revision` to now unless a live segmented claim holds it. */
  touchUnclaimedProjectionJob(job: ProjectionRebuildSql.ProjectionJobKey): Promise<void>;
  /** Moves the time of the job still queued at `job.revision` to now; false when no such job is queued. */
  deferProjectionJob(job: ProjectionRebuildSql.ProjectionJobKey): Promise<boolean>;

  // Facts statements, repair classifiers and loop retirement (engine-sql/facts-repair.ts). Each runs the statement its caller ran through executeRaw.
  /** Closed loops whose commitment fact is still active and retirable (same source, no other open loop references it), in id order; `loopId` null is every loop. Reads open_loops. */
  loopFactDrift(sourceIds: string[], loopId: number | null): Promise<FactsRepairSql.LoopFactDriftRow[]>;
  /** A loop already closed whose commitment fact is still active (the retry path of `loops_close`); `sourceId` null is unscoped. Reads open_loops. */
  closedLoopWithActiveFact(sourceId: string | null, loopId: number): Promise<FactsRepairSql.ClosedLoopRow | null>;
  /** Active, unsuperseded facts of the capture `lanes` in these sources whose attribution is the user or unset, optionally only `ids`, in (source, id) order. */
  listSessionFactsForClassification(sourceIds: string[], lanes: string[], ids: number[] | null): Promise<FactsRepairSql.SessionFactRow[]>;
  /** For each fact in `ids`: whether an owner twin exists outside the capture `lanes`, and the sessions of its capture-lane twins. */
  listSessionFactTwins(ids: number[], lanes: string[]): Promise<FactsRepairSql.SessionFactTwinRow[]>;
  /** Active, unsuperseded capture-lane facts of these sources with their fingerprint and whether a legitimate (other-lane) twin exists, in (source, id) order. */
  listCapturedFactsForClassification(sourceIds: string[], lanes: string[], ids: number[] | null): Promise<FactsRepairSql.CapturedFactRow[]>;
  /** The bounded count of the default (evidenced) set of label facts, capped at `cap`. Reads open_loops and fact_withdrawals. */
  countLabelFacts(sourceIds: string[], cap: number, args: FactsRepairSql.LabelFactCountArgs): Promise<{ count: number; capped: boolean }>;
  /** Expired fenceless extractor facts of these sources (or of one page `slug`) with the page, withdrawal, duplicate, fence and receipt evidence, in (source, page, id) order. Reads persistence_requests and fact_withdrawals. */
  listExtractorFactsForClassification(sourceIds: string[], slug: string | null): Promise<FactsRepairSql.ExtractorFactRow[]>;
  /** Active typed facts consolidation closed at their own instant, with the facts of their take that state the same claim then, in (source, id) order. Backs `gbrain repair consolidate-ties`' preview. */
  listClosedConsolidationTies(sourceIds: string[]): Promise<FactsRepairSql.ClosedTieRow[]>;
  /** Every `entity_slug` of these sources with no live page: its database-only fact ids and its fenced fact count, in (source, slug) order. Backs `gbrain repair facts-rehome`'s preview. */
  listPagelessEntityFacts(sourceIds: string[]): Promise<FactsRepairSql.PagelessEntityRow[]>;
  /** Ontology rows of these sources carrying the fence step's signature, with their withdrawn, consolidated and duplicate flags, in id order. Reads fact_withdrawals. Backs `gbrain repair ontology-facts` and doctor's ontology check. */
  listOntologyFactCandidates(sourceIds: string[]): Promise<FactsRepairSql.OntologyCandidateRow[]>;
  /** Active facts sharing a source, visibility, speaker and fingerprint with another, less the audit sources `excludedSources`, in (source, visibility, fingerprint, speaker, fenced first, created_at, id) order. Backs `gbrain repair duplicate-facts`' preview. */
  listDuplicateFactRows(sourceIds: string[], excludedSources: string[]): Promise<FactsRepairSql.DuplicateFactRow[]>;
  /** The active facts of a source whose `valid_from` falls on the UTC day `day` (`YYYY-MM-DD`), in id order. Backs `gbrain repair fact-claim-dates`' preview. */
  listFactsOnValidDay(sourceId: string, day: string): Promise<FactsRepairSql.FactClaimDayRow[]>;
  /** The live page of a source recorded at `path` (the lowest id), or null. Backs `gbrain repair url-clone-fences`' preview and its identity recheck. */
  readLivePageByPath(sourceId: string, path: string): Promise<{ id: number | string; slug: string } | null>;
  /** Every candidate fact of a purged page of these sources (or only `ids`) with its exclusion flags and whether a purge record names its page, in (source, slug, id) order. Reads page_purges, fact_withdrawals and open_loops. Backs `gbrain repair purged-page-facts`. */
  listPurgedPageFactCandidates(sourceIds: string[], ids: number[] | null): Promise<FactsRepairSql.PurgedCandidateRow[]>;
  /** The active facts of a source with no fence position (ontology rows too), with whether the entity has a live and a deleted page, in (entity, no entity first, id) order. Backs `gbrain repair facts-home`'s scan. */
  listFactsHomeCandidates(sourceId: string): Promise<FactsRepairSql.FactsHomeCandidateRow[]>;
  /** The fence rows held on a holding page of the source that name an entity, with whether the entity has a live page and whether the row is over `days` days old, in (entity, id) order. Backs `gbrain repair facts-home`'s scan. */
  listHeldHomeRows(sourceId: string, days: number): Promise<FactsRepairSql.HeldHomeRow[]>;
  /** The active fence rows of a source whose page is not live, with that page's slug, by id. Backs `gbrain repair facts-home`'s scan. */
  listOrphanedFenceRows(sourceId: string): Promise<Array<{ id: number | string; slug: string }>>;
  /** Whole fact rows of a source as comparable snapshots, by id; `lock` takes FOR UPDATE (a SQL transaction only). Backs the approved-set digests of the maintenance repairs. */
  readFactSnapshots(sourceId: string, ids: number[], lock: boolean): Promise<FactsRepairSql.FactSnapshotRow[]>;
  /** The live synthesized concepts of these sources (only `conceptIds` when given) with their stored visibility and size, by id, under a `timeoutMs` statement bound. Backs `gbrain repair visibility`'s lineage class. */
  listConceptLineageRows(sourceIds: string[], conceptIds: number[] | null, timeoutMs: number): Promise<FactsRepairSql.VisibilityPageRow[]>;
  /** Each (concept, atom) input of these concepts: from a concept-provenance link (`linked`) or only from the atom's `concepts:` list. Backs `gbrain repair visibility`'s lineage class. */
  listConceptInputRows(conceptIds: number[], timeoutMs: number): Promise<FactsRepairSql.ConceptInputRow[]>;
  /** The live pages of these sources named by slug with their stored visibility, size and whether a label guard is raised, by id. Reads page_label_guards. Backs `gbrain repair visibility --slug`. */
  listNamedVisibilityRows(sourceIds: string[], slugs: string[], timeoutMs: number): Promise<Array<FactsRepairSql.VisibilityPageRow & { guarded: boolean }>>;
  /** The bounded count of facts of a purged page, by class, capped at `cap`. Reads page_purges, fact_withdrawals and open_loops. */
  countPurgedPageFacts(sourceIds: string[], cap: number): Promise<{ evidenced: number; ambiguous: number; capped: boolean }>;
  /** Facts a facts-fence generation (`fenceKind`) retired that no withdrawal covers, in (source, page, id) order; `slug` null is every page. Reads derived_generations, derived_generation_items and fact_withdrawals. */
  listUnwithdrawnFacts(sourceIds: string[], slug: string | null, fenceKind: string): Promise<FactsRepairSql.UnwithdrawnFactRow[]>;
  /** Active `world` facts held in, or extracted from, a page that is private by its visibility, declared lineage or a privacy alias, optionally only `ids`, in id order; `readable` is whether the holding page hides the row from a remote caller. */
  listWorldFactsFromPrivateSources(sourceIds: string[], ids: number[] | null): Promise<FactsRepairSql.WorldFactFromPrivateSourceRow[]>;
  /** The ids of the sources that are not archived, in id order (the repair previews that name `--source` when more than one). */
  listActiveSourceIds(): Promise<Array<{ id: string }>>;
  /** The brain id a repair preview hashes (`persistence_brain.brain_id`), or null when the brain has no such row. */
  readRepairBrainId(): Promise<string | null>;
  /** Active, unresolved `fact`/`self` takes of these sources with the facts consolidated into each, one grouped pass, in (source, slug, id) order; `ids` null is every take. */
  listAgentSessionTakeCandidates(sourceIds: string[], ids: number[] | null, noteMark: string): Promise<FactsRepairSql.AgentSessionTakeCandidateRow[]>;
  /** The named facts of the source already attributed to `other` and neither expired nor superseded, with their context. */
  listSettledSessionFacts(sourceId: string, ids: number[]): Promise<Array<{ id: number | string; context: string | null }>>;
  /** Re-attributes the named database-only user facts of the source to `other`, appending each note once after `separator`; returns the changed ids. Run it on the transaction. */
  reattributeSessionFacts(sourceId: string, facts: Array<{ id: number; note: string }>, separator: string): Promise<Array<{ id: number | string }>>;
  /** Retires the named active `fact`/`self` takes of the source whose contributing facts are all non-user; returns the retired ids. Run it on the transaction. */
  retireSessionTakes(sourceId: string, takeIds: number[]): Promise<Array<{ id: number | string }>>;
  /** The named unexpired facts of the source with their claim and fence row number. */
  listFenceRewriteRows(sourceId: string, ids: number[]): Promise<Array<{ id: number | string; fact: string; row_num: number }>>;
  /** The named facts of the source attributed to `other`. */
  listOtherAttributedFactIds(sourceId: string, ids: number[]): Promise<Array<{ id: number | string }>>;
  /** The named takes that are inactive. */
  listInactiveTakeIds(ids: number[]): Promise<Array<{ id: number | string }>>;
  /** Expires the named active database-only facts of the source, putting `context` before their own; returns the expired ids. Run it on the transaction. */
  expireCapturedFacts(sourceId: string, ids: number[], context: string): Promise<Array<{ id: number | string }>>;
  /** The named facts of the source that are expired. */
  listExpiredFactIds(sourceId: string, ids: number[]): Promise<Array<{ id: number | string }>>;
  /** Per page-less `entity_slug` of these sources: the database-only fact ids and the count of fence-held facts, in (source, slug) order. */
  /** The id and incarnation (as text) of each named source, in id order. */
  /** Whether the `from` and `to` pages are live in the source and the database-only fact ids keyed under `from`. Run it on the transaction. */
  readEntityRehomeState(sourceId: string, fromSlug: string, toSlug: string): Promise<FactsRepairSql.EntityRehomeState | null>;
  /** Re-keys the database-only facts of the source from `fromSlug` to `toSlug`. Run it on the transaction. */
  rehomeEntityFacts(sourceId: string, fromSlug: string, toSlug: string): Promise<void>;
  /** Records every input of one derived row (idempotent), in the transaction that writes the row. */
  recordDerivationEdges(derived: FactsTrustSql.DerivationEdgeRef, sourceId: string | null, edges: readonly FactsTrustSql.DerivationEdgeRef[]): Promise<void>;
  /** Expires these facts of the source; returns how many rows it touched. */
  expireDerivedFacts(ids: number[], sourceId: string): Promise<number>;
  /** Deactivates these takes on pages of the source; returns how many rows it touched. */
  deactivateDerivedTakes(ids: number[], sourceId: string): Promise<number>;
  /** Soft-deletes these pages of the source; returns one row per page now hidden, `now` true when this call hid it (#9653). */
  softDeleteDerivedPages(ids: number[], sourceId: string): Promise<Array<{ id: number; now: boolean }>>;
  /** Marks each derived row of `table` as needing re-derivation; `hiddenNow` names the pages this call just hid (#9653). */
  markNeedsRederive(table: string, ids: string[], sourceId: string, requestId: string | null, reason: string, hiddenNow: string[]): Promise<void>;
  /** Every active conversation slot row of the given slots under the pool read policy, by valid_from, id. */
  listSlotRows(scope: FactsTrustSql.FactPoolScope, slots: ReadonlyArray<{ source_id: string; entity_slug: string; dimension: string }>): Promise<FactsRecallSql.SlotFactRow[]>;

  /**
   * Declares persistence protocol 2 for the current transaction (`gbrain.persistence_protocol`), with the durable-write
   * settings when given, and returns the brain's persistence id read under the brain row's share lock (null when the
   * row is missing). Outside a transaction the declaration ends with its statement. engine-sql/persistence-declaration.ts.
   */
  declarePersistence(opts?: { durable?: DurablePersistenceSettings }): Promise<string | null>;
  /** Synchronous commit for the rest of the current transaction (engine-sql/persistence-declaration.ts); nothing outside one. */
  requireSynchronousCommit(): Promise<void>;
  /** Local writer registrations by id descending, revoked ones included, before the `before` id; never the credential hash. */
  listLocalWriters(opts: { before: string | null; limit: number }): Promise<LocalWriterListRow[]>;
  /** Revokes a local writer registration, keeping an earlier revocation time; true when the registration exists. */
  revokeLocalWriterRow(id: string): Promise<boolean>;
  /** An OAuth client's receipt grant row, deleted or not, or undefined; `lock` reads it `FOR SHARE` (engine-sql/access-grants.ts). */
  readOAuthClientReceiptGrant(clientId: string, opts?: { lock?: boolean }): Promise<AccessGrantsSql.ReceiptClientGrant | undefined>;
  /** An access token's receipt grant row, revoked or not, or undefined; `lock` reads it `FOR SHARE`. */
  readAccessTokenReceiptGrant(tokenId: string, opts?: { lock?: boolean }): Promise<AccessGrantsSql.ReceiptTokenGrant | undefined>;
  /** A live (not deleted) OAuth client's membership grant row read `FOR SHARE` (unless `lock` is false), or undefined. */
  readOAuthClientMemberGrant(clientId: string, opts?: { lock?: boolean }): Promise<AccessGrantsSql.MemberClientGrant | undefined>;
  /** A live (not revoked) access token's grant columns read `FOR SHARE` (unless `lock` is false), or undefined. */
  readAccessTokenMemberGrant(tokenId: string, opts?: { lock?: boolean }): Promise<AccessGrantsSql.MemberTokenGrant | undefined>;
  /** A local writer's grant ceiling and revoked_at read `FOR SHARE`, revoked or not, or undefined. */
  readLocalWriterMemberGrant(id: string): Promise<AccessGrantsSql.MemberLocalWriterGrant | undefined>;
  /** The shared-skill serving epoch, or null when the brain has no shared-skill state row. */
  readSharedSkillServingEpoch(): Promise<string | null>;
}
