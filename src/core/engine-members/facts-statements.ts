import type { PageFileOrigin } from '../engine-sql/facts-cycle.ts';
import type * as AccessGrantsSql from '../engine-sql/access-grants.ts';
import type * as OntologyRepairSql from '../engine-sql/ontology-repair.ts';
import type * as PurgeReceiptSql from '../engine-sql/purge-receipt.ts';
import type * as SegmentedPurgeWritesSql from '../engine-sql/segmented-purge-writes.ts';
import type * as PurgeStoresSql from '../engine-sql/purge-stores.ts';

import type { DurablePersistenceSettings } from '../engine-sql/persistence-declaration.ts';
import type * as FactsCycleSql from '../engine-sql/facts-cycle.ts';
import type * as FactsPurgePlanSql from '../engine-sql/facts-purge-plan.ts';
import type * as FactsPurgeSql from '../engine-sql/facts-purge.ts';
import type * as FactsRecallSql from '../engine-sql/facts-recall.ts';
import type { UnslottedTransitionRow } from '../facts/slots.ts';
import type * as FactsTrustSql from '../engine-sql/facts-trust.ts';
import type * as ProjectionRebuildSql from '../engine-sql/projection-rebuild.ts';
import type * as ProjectionQueueSql from '../engine-sql/projection-queue.ts';
import type { ProjectionScanCursor } from '../page-state/projection-window.ts';

import type * as PagePurgeJournalSql from '../engine-sql/page-purge-journal.ts';
import type * as PagePurgeSql from '../engine-sql/page-purge.ts';
import type * as PagePurgeSweepSql from '../engine-sql/page-purge-sweep.ts';
import type * as RetentionPurgeSql from '../engine-sql/retention-purge.ts';
import type * as OriginHoldsSql from '../engine-sql/origin-holds.ts';
import type { DerivedOriginPark } from '../persistence/derived-origin-hold.ts';

export interface FactsStatementMembers {
  deletePurgedPageHolds(sourceId: string, slug: string, pageId?: number | null): Promise<string[]>;
  deleteOriginHoldRows(op: 'derived-origin-park' | 'owed-page-purge', pageIds: readonly number[]): Promise<number>;
  listNearestFacts(q: FactsRecallSql.NearestFactsQuery): Promise<FactsRecallSql.PoolFactRow[]>;
  listCallOffCueFacts(scope: FactsTrustSql.FactPoolScope, pairs: ReadonlyArray<{ source_id: string; entity_slug: string }>): Promise<FactsRecallSql.CueFactRow[]>;
  listPooledFactRows(scope: FactsTrustSql.FactPoolScope, filters: FactsTrustSql.FactPoolFilters | undefined, ids: readonly number[]): Promise<FactsRecallSql.FactRowSqlShape[]>;
  listPoolUnbackedKeys(scope: FactsTrustSql.FactPoolScope, keys: readonly string[], limit: number, filters?: FactsTrustSql.FactPoolFilters, history?: boolean): Promise<Array<{ source_id: string; entity_slug: string }>>;
  listPoolEntityPairs(scope: FactsTrustSql.FactPoolScope, filters: FactsTrustSql.FactPoolFilters): Promise<Array<{ source_id: string; entity_slug: string }>>;
  readFactsEmbeddingColumn(): Promise<{ type: string; dims: number } | null>;
  releaseStaleOriginParkHolds(op: string): Promise<void>;
  /** Writes the park of a page; one that held an owner's purge keeps it when the new park names none. Writes op_checkpoints; run it in the purge transaction. */
  upsertDerivedOriginPark(pageId: number, park: DerivedOriginPark): Promise<void>;
  /** Records the owner's purge owed for a tombstone and binds the park that holds the request to it; rows written per record. Writes op_checkpoints; run it in the purge transaction. */
  recordOwedPurgeRows(pageId: number, requestId: string): Promise<OriginHoldsSql.OwedPurgeRows>;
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
  /** Marks the failure records of a source whose writer is not active. Writes op_checkpoints. */
  markPurgeParksInactive(op: string, sourceId: string): Promise<void>;
  /** The parked origins a manual purge's preview counts as released, under the purge's other holds. Reads pages and op_checkpoints. */
  listReleasedPurgeOrigins(release: readonly number[], excludeIds: readonly number[], hours: string): Promise<RetentionPurgeSql.ReleasedPurgeOrigin[]>;
  /** The concept tombstones whose re-derive mark is open at their delete (purge-deleted.ts readRederiveHeldConcepts). */
  listRederiveHeldConceptIds(): Promise<number[]>;
  /** The ids of every tombstone expired past `hours` (purge-deleted.ts purgeExpired, the in-purge recheck's read). */
  listExpiredPageIds(hours: string): Promise<number[]>;
  listPurgeOrigins(ids:readonly number[],recheckParked:boolean):Promise<import('../engine-sql/origin-purge-reads.ts').OriginRefInput[]>;
  readSharedSkillServingEpoch(): Promise<string | null>;
  recordDerivationEdges(derived: FactsTrustSql.DerivationEdgeRef, sourceId: string | null, edges: readonly FactsTrustSql.DerivationEdgeRef[]): Promise<void>;
  matchSavedFacts(q: FactsTrustSql.SavedFactsMatchQuery): Promise<FactsTrustSql.SavedFactMatchRow[]>;
  countUncomparableFacts(q: FactsTrustSql.UncomparableFactsQuery): Promise<Array<{ source_id: string; n: number }>>;
  readEntityNewestFacts(q: FactsTrustSql.EntityNewestFactsQuery): Promise<FactsTrustSql.EntityNewestFactRow[]>;
  /** The withdrawal a save of a forgotten claim meets, or `hidden` when the caller sees none of its withdrawn rows (facts/single-prepare.ts factWithdrawnRefusal). */
  readClaimWithdrawal(q: FactsTrustSql.ClaimWithdrawalQuery): Promise<FactsTrustSql.ClaimWithdrawal>;
  /** Active facts about the entity, kind and visibility that are more trusted than the writer: the keyless conflict slot's candidates. */
  listLexicalContestCandidates(opts: { sourceId: string; entitySlug: string; kind: string; visibility: string; pageSlug?: string; writer: import('../trust/tier.ts').TrustTier }): Promise<Array<{ id: number; fact: string; trust_tier: string }>>;
  /** The active non-world copy of a claim that a world write would restate, more trusted than the writer, when no active world copy exists. */
  listRestatedPrivateCopies(opts: { sourceId: string; claim: string; entity: string | null; writer: import('../trust/tier.ts').TrustTier }): Promise<Array<{ id: number; visibility: string; trust_tier: string }>>;
  /** decideSingleFact's exact match: the first active copy of a claim (engine-sql/facts-purge.ts findActiveSingleFact). */
  findActiveSingleFact(opts: { sourceId: string; entitySlug: string | null; visibility: string; fact: string; attributedTo: string | null; pageSlug: string | null; remoteFloor: boolean; newest?: boolean }): Promise<FactsPurgeSql.ExactFactRow | null>;
  /** remember's linking read: the newest active copy of a claim with no entity (engine-sql/facts-purge.ts findActiveUnlinkedFactCopy). */
  findActiveUnlinkedFactCopy(opts: { sourceId: string; visibility: string; fact: string; pageSlug: string | null; excludePrivate: boolean }): Promise<{ id: number } | null>;
  /** decideSingleFact's candidate read: the fence position, trust tier and claim slot of the facts `ids`. */
  listSingleFactMetadata(opts: { sourceId: string; ids: number[]; remoteFloor: boolean }): Promise<FactsPurgeSql.SingleFactMetadataRow[]>;
  readAccessTokenMemberGrant(tokenId: string, opts?: { lock?: boolean }): Promise<AccessGrantsSql.MemberTokenGrant | undefined>;
  readOAuthClientReceiptGrant(clientId: string, opts?: { lock?: boolean }): Promise<AccessGrantsSql.ReceiptClientGrant | undefined>;
  /** The facts backstop's pending read: a queued facts-backstop effect or a facts-absorb job in `jobStates` for the page (engine-sql/facts-backstop.ts). */
  hasPendingFactsExtraction(pageId: number | string, jobStates: readonly string[]): Promise<boolean>;
  /** The facts backstop's finished read: a completed facts-absorb job for the page without `result.skipped`. */
  hasCompletedFactsExtraction(pageId: number | string): Promise<boolean>;
  /** An access token's receipt grant row, revoked or not, or undefined; `lock` reads it `FOR SHARE`. */
  readAccessTokenReceiptGrant(tokenId: string, opts?: { lock?: boolean }): Promise<AccessGrantsSql.ReceiptTokenGrant | undefined>;
  matchHeadStems(heads: readonly string[], terms: readonly string[]): Promise<FactsTrustSql.HeadStemRow[]>;
  listFactsForRelevance(q: FactsTrustSql.FactRelevanceQuery): Promise<FactsTrustSql.FactRelevanceRow[]>;
  /** Each page of one of `pageTypes` a fact of `ids` was taken from, with whether the page changed after the fact was saved (search/transcript-quote.ts). */
  listFactQuotedPageMatches(opts: Parameters<typeof FactsTrustSql.listFactQuotedPageMatches>[1]): Promise<FactsTrustSql.FactQuotedPageMatch[]>;
  deletePurgedPageTrustProposals(sourceId: string, pageId: number, factIds: number[], takeIds: number[]): Promise<number>;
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
  /** The page's facts (filed on it or extracted from it and filed on none); how many. Writes facts; run it in the purge transaction. */
  deletePurgedPageFacts(sourceId: string, slug: string): Promise<number>;
  /** The gate receipts that name the page, one of its facts or takes, or one of its held writes (`holdIds`, as text); how many. Writes write_gate_receipts; run it in the purge transaction. */
  deletePurgedPageGateReceipts(pageId: number, factIds: number[], takeIds: number[], holdIds: string[]): Promise<number>;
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
  /** One claim-sweep statement (#9743): the unreferenced texts of the source after `cursor` (a sha256 as hex) in sha order, `chunkBytes` of them at most, and those that hold a claim form deleted. Writes page_segment_texts; run it in the purge transaction. */
  sweepPageTextsForClaims(sourceId: string, cursor: string, forms: readonly string[], chunkBytes: number): Promise<PagePurgeSweepSql.ClaimTextSweep>;
  listRekeyLosers(sourceId: string, move: OntologyRepairSql.RekeyMove): Promise<Array<{ id: number | string; keep: number | string }>>;
  deleteRekeyLosers(ids: number[]): Promise<void>;
  repointSupersededToKept(ids: number[], keeps: number[]): Promise<void>;
  clearOntologySlots(ids: number[]): Promise<void>;
  continueDerivationSweep(sourceId: string, opts: PurgeReceiptSql.DerivationSweepOptions, limits: PurgeReceiptSql.DerivationSweepLimits, hooks?: PurgeReceiptSql.DerivationSweepHooks): Promise<PurgeReceiptSql.DerivationSweepResult>;
  relationExists(table: string): Promise<boolean>;
  listDerivationClaimForms(claims: readonly string[]): Promise<string[]>;
  readFactActivity(id: number, sourceId: string): Promise<{ active: boolean; text_hash: string } | null>;
  readDerivationPurgeState(requestId: string): Promise<PurgeReceiptSql.DerivationPurgeState | null>;
  recordDerivationPurgeRow(row: PurgeReceiptSql.DerivationPurgeRecord): Promise<void>;
  listActiveFactsForEntity(sourceId: string, entitySlug: string, limit: number): Promise<FactsCycleSql.EvidenceFactRow[]>;
  readFactSubject(id: number): Promise<FactsCycleSql.FactSubjectRow | null>;
  maxFenceRowNum(sourceId: string, slug: string): Promise<number>;
  expireFactSuperseded(factId: number, validUntil: string | null): Promise<void>;
  /** remember's supersede: expires and links the old fact, in the caller's transaction (engine-sql/facts-trust.ts retireSupersededFact). */
  retireSupersededFact(q: { oldId: number; sourceId: string; newId: number; until: Date | null }): Promise<void>;
  expireFactAtDate(factId: number, today: string): Promise<void>;
  listPurgeVersionBodies(query: SegmentedPurgeWritesSql.PurgeVersionBodyQuery): Promise<SegmentedPurgeWritesSql.PurgeVersionBodyRow[]>;
  deletePurgedFeedbackRows(sourceId: string, slugs: readonly string[]): Promise<PurgeStoresSql.PurgedFeedbackRows>;
  deletePurgedNameStoreRows(sourceId: string, slugs: readonly string[]): Promise<PurgeStoresSql.PurgedNameStoreRows>;
  clearQueryCache(sourceId?: string): Promise<number | null>;
  listLivePageTitles(sourceId: string, slugs: string[]): Promise<Array<{ slug: string; title: string | null }>>;
  computeFactFingerprints(texts: string[]): Promise<string[]>;
  listRequestsForSlugs(sourceId: string, slugs: readonly string[], limit: number, after: string): Promise<PagePurgeJournalSql.SlugRequestRow[]>;
  readJournalCeiling(sourceId: string): Promise<string | null>;
  sweepJournalChunk(q: PagePurgeJournalSql.JournalChunkQuery): Promise<PagePurgeJournalSql.JournalSweepChunk>;
  readEffectBytes(requestId: string): Promise<number>;
  redactWriteRequestRow(redaction: PagePurgeJournalSql.RequestRedaction): Promise<void>;
  releaseTerminalBytes(key: string, bytes: number): Promise<void>;
  listStagingPartEdges(sourceId: string, keep: number, after: { id: string; part: number }): Promise<FactsPurgeSql.StagingPartEdge[]>;
  listStagingsHoldingClaim(sourceId: string, claim: string): Promise<string[]>;
  purgeSubjectPageLive(sourceId: string, slug: string): Promise<boolean>;
  listPurgePagesById(sourceId: string, pageIds: number[]): Promise<FactsPurgeSql.PurgePageRef[]>;
  listPurgeMatchCandidates(sourceId: string, text: string): Promise<FactsPurgeSql.PurgeMatchRow[]>;
  listRequestsCarryingClaim(q: FactsPurgePlanSql.PurgeClaimNeedles & { limit: number }): Promise<FactsPurgePlanSql.PurgeRequestTarget[]>;
  planFactPurgeIds(sourceId: string, visibility: string, factHash: string, subject: string): Promise<Array<{ id: number }>>;
  listPagesForPurgeRewrite(sourceId: string, pageIds: number[]): Promise<Array<Record<string, unknown>>>;
  updatePageBodyForPurge(sourceId: string, pageId: number, compiled: string, timeline: string, hash: string): Promise<void>;
  lockPurgeSource(sourceId: string): Promise<FactsPurgeSql.PurgeSourceLock | null>;
  deletePurgedTakes(takeIds: number[]): Promise<number>;
  deletePurgeTrustProposals(sourceId: string, factIds: number[], takeIds: number[]): Promise<number>;
  deletePurgeOpenLoops(sourceId: string, factIds: number[]): Promise<number>;
  deletePurgeWriteGateHolds(sourceId: string, factHash: string): Promise<string[]>;
  deletePurgeWriteGateReceipts(factIds: string[], takeIds: string[], holdIds: string[]): Promise<number>;
  blankPurgeCoreEditNotices(sourceId: string, loweredFact: string): Promise<number>;
  deletePurgedFacts(factIds: number[], sourceId: string): Promise<number>;
  deletePurgedChunks(pageIds: number[]): Promise<number>;
  /** Deletes every fact row on these probe pages of the source (bootstrap verify's cleanup). */
  deleteProbePageFacts(sourceId: string, slugs: readonly string[]): Promise<void>;
  /** The live page's stored body, or null for no live page. `lock` takes the row lock (inside a transaction). */
  readLiveStoredBody(sourceId: string, slug: string, lock?: boolean): Promise<FactsCycleSql.StoredBodyRow | null>;

  // Facts statements, purge, withdrawal, relink and fence repair (engine-sql/facts-purge.ts). Each runs the statement its caller ran through executeRaw.

  countFactFingerprintLeftovers(sourceId: string, factHash: string, visibility: string, subject: string): Promise<number>;
  loadPurgeTarget(id: number, sourceId: string): Promise<FactsPurgeSql.PurgeTargetRow | null>;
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
  /** The newest open stint of the dimension other than `excludeId`, with its stored trust tier (SQL in engine-sql/facts-trust.ts); `dimension` is already normalised; null for none. */
  readOntologyRival(sourceId: string, entitySlug: string, dimension: string, excludeId: number): Promise<{ id: number; trust_tier: string } | null>;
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
  /** The first 20 rows a named purge probe lists (link, timeline and raw data rows still carrying the claim). */
  listPurgeProbeItems(probe: FactsPurgePlanSql.PurgeProbe & { kind: 'named' }): Promise<string[]>;
  /** Each chunk of the page with its recorded embedding input and whether its vector in `column` is current under `provenanceModel`. */
  readChunkKeepState(pageId: number, provenanceModel: string | null, column: ProjectionRebuildSql.KeepColumn): Promise<ProjectionRebuildSql.ChunkKeepState[]>;
  /** Clears and marks pending the vector in `column` of each chunk of the page that is of another model, embedded from other text, or not in `currentIds`. */
  clearUnkeptChunkVectors(pageId: number, provenanceModel: string | null, column: ProjectionRebuildSql.KeepColumn, currentIds: readonly number[]): Promise<void>;
  /** Every stored chunk of the page with its recorded embedding input hash (the contextual-mode proof). */
  readChunkInputHashes(pageId: number): Promise<ProjectionRebuildSql.ChunkInputHash[]>;
  /** Clears the vector in `column` and its embedding record on the named chunks of the page and marks them pending now. */
  clearChunkEmbeddingsByIds(pageId: number, column: ProjectionRebuildSql.KeepColumn, ids: readonly number[]): Promise<void>;
  /** Records `hashes[i]` as the embedding input hash of the page's chunk `ids[i]`. */
  writeChunkInputHashes(pageId: number, ids: readonly number[], hashes: readonly string[]): Promise<void>;
  /** Stamps the chunker version a sealed projection was built with on the page. */
  setProjectionChunkerVersion(sourceId: string, slug: string, version: number): Promise<void>;
  /** Whether a queue row of a live inline page (with `media`, or a sealable image) is queued and not marked failed. */
  hasDrainableProjectionJob(opts?: { media?: boolean }): Promise<boolean>;
  /** The queued rows of live segmented pages of active sources that `filter` admits, oldest first, at most max(1, limit). */
  listPendingSegmentedProjections(filter: ProjectionQueueSql.SegmentedProjectionFilter): Promise<ProjectionQueueSql.PendingSegmentedProjection[]>;
  /** #6803: the resident's selection, the recency lane then the key window after `cursor.after`; one row of nulls but `high_water` when empty. */
  selectProjectionWindowJobs(cursor: Pick<ProjectionScanCursor, 'after' | 'highWater'>, retryCooldown: boolean): Promise<ProjectionQueueSql.ProjectionWindowRow[]>;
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
  /** The live page's id, knowledge revision and whether its text projection is sealed at it; null when the page is gone. */
  readProjectionHead(sourceId: string, slug: string): Promise<ProjectionRebuildSql.ProjectionHead | null>;
  /** Whether another continuation's live claim (not `claim`) holds the page's deferred chunk replacement at `revision`. */
  isDeferredReplacementHeld(sourceId: string, slug: string, revision: string, claim: string): Promise<boolean>;
  /** Gives the job still queued at `job.revision` the reason `claim` at now. */
  renewDeferredReplacementClaim(job: ProjectionRebuildSql.ProjectionJobKey, claim: string): Promise<void>;
  /** Hands a continuation's claim back: every job of `slug` whose reason is still `claim` gets the deferred replacement reason, its time unchanged. */
  releaseDeferredReplacementClaim(slug: string, claim: string): Promise<void>;
  /** Queues the live page at its knowledge revision with `reason` at now, or moves its queued row there. */
  queuePageProjectionJob(sourceId: string, slug: string, reason: string): Promise<void>;
  /** The stored provenance (`facts.source`) of these facts of the source. */
  listFactProvenance(sourceId: string, ids: number[]): Promise<Array<{ id: number | string; source: string | null }>>;
  /** Expires these facts of the source; returns how many rows it touched. */
  expireDerivedFacts(ids: number[], sourceId: string): Promise<number>;
  /** Deactivates these takes on pages of the source; returns how many rows it touched. */
  deactivateDerivedTakes(ids: number[], sourceId: string): Promise<number>;
  /** Soft-deletes these pages of the source; returns one row per page now hidden, `now` true when this call hid it (#9653). */
  softDeleteDerivedPages(ids: number[], sourceId: string): Promise<Array<{ id: number; now: boolean }>>;
  /** Marks each derived row of `table` as needing re-derivation; `hiddenNow` names the pages this call just hid (#9653). */
  markNeedsRederive(table: string, ids: string[], sourceId: string, requestId: string | null, reason: string, hiddenNow: string[]): Promise<void>;
  /** The durable receipt of a write still queued, running or recovering, or null. */
  readPendingWriteReceipt(principalKind: string, principalId: string, requestId: string): Promise<{ request_id: string; state: string } | null>;
  /** Takes a shared row lock on the source for the rest of the transaction. */
  lockSourceShared(sourceId: string): Promise<void>;
  /** The active facts of the source extracted under `session` or whose context names the page, in id order. */
  listFactsToRetireFromPage(sourceId: string, session: string, slug: string, pattern: string): Promise<FactsTrustSql.RetireFactRow[]>;
  /** The withdrawal a remote save onto a member page meets, or null (GST-2346). */
  readMemberPageWithdrawal(q: FactsTrustSql.MemberPageWithdrawalQuery): Promise<FactsTrustSql.WithdrawalRow | null>;
  /** The visibility of one fact of the source, or null. */
  readFactVisibility(id: number, sourceId: string): Promise<{ visibility: string } | null>;
  /** The fact a `remember.replaces` names, with whether the withdrawal ledger covers it, or null. */
  readReplacementTarget(q: FactsTrustSql.ReplacementTargetQuery): Promise<FactsTrustSql.ReplacementTargetRow | null>;
  /** The columns a forget decides on, for one fact by id, or null. */
  readFactForForget(id: number): Promise<FactsTrustSql.ForgetFactRow | null>;
  /** Every active conversation slot row of the given slots under the pool read policy, by valid_from, id. */
  listSlotRows(scope: FactsTrustSql.FactPoolScope, slots: ReadonlyArray<{ source_id: string; entity_slug: string; dimension: string }>, opts?: FactsRecallSql.SlotRowsOptions): Promise<FactsRecallSql.SlotFactRow[]>;
  /** Readable active unslotted conversation facts that can end a slot, newest `limit` per source/entity pair. */
  readUnslottedTransitionRows(q: FactsRecallSql.UnslottedTransitionQuery): Promise<UnslottedTransitionRow[]>;

  /**
   * Declares persistence protocol 2 for the current transaction (`gbrain.persistence_protocol`), with the durable-write
   * settings when given, and returns the brain's persistence id read under the brain row's share lock (null when the
   * row is missing). Outside a transaction the declaration ends with its statement. engine-sql/persistence-declaration.ts.
   */
  declarePersistence(opts?: { durable?: DurablePersistenceSettings }): Promise<string | null>;
  /** Synchronous commit for the rest of the current transaction (engine-sql/persistence-declaration.ts); nothing outside one. */
  requireSynchronousCommit(): Promise<void>;
  /** The recorded file origin of the live page at (source, slug), a tombstone too with `includeDeleted`; null for none. */
  readPageFileOrigin(sourceId: string, slug: string, opts?: { includeDeleted?: boolean }): Promise<PageFileOrigin | null>;
  listSimilarActiveFacts(opts: { sourceId: string; factId: number; remote: boolean; excludePrivate: boolean; minCosine: number; limit: number }): Promise<FactsPurgeSql.SimilarActiveFacts>;
}
