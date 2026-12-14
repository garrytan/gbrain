/** Part 7b (7.3 purge and 7.5 repair): the BrainEngine members of group r, the statements the repair and purge-replay callers still ran through `executeRaw`. */
import type { RequestState, WriteRequest } from '../persistence/model.ts';
import type { AttributionTable } from '../engine-sql/part7b-7375-s.ts';
import type { KnownFactBeliefKey, PurgeFactRow, PurgePageRevisionRow, PurgeTakeRow, ReplayedPageRow } from '../engine-sql/part7b-7375-r.ts';
import type { ExtractionRequestRow, LostCallerWriteRow, CommittedSlugSpan, CommittedDigestSpan, SupersessionRow } from '../engine-sql/part7b-7375-r.ts';

export interface Part7b7375RepairMembers {
  /** The `completed_keys` array of the repair runner's cursor checkpoint (`op='repair'`) under `fingerprint`, or null when none (repair/core.ts readCursor). */
  readRepairCursor(fingerprint: string): Promise<unknown[] | null>;
  /** Stores the repair cursor checkpoint: `completed_keys` becomes the one-element array `[record]`, the row stamped now (repair/core.ts writeCursor). */
  writeRepairCursor(fingerprint: string, record: unknown): Promise<void>;
  /** Drops the repair cursor checkpoint under `fingerprint`; none is a no-op (repair/core.ts writeCursor, a finished run). */
  deleteRepairCursor(fingerprint: string): Promise<void>;
  /** The lifetime-id and terminal-byte totals of the journal counters named by `keys` that exist (repair/core.ts capacity). */
  readJournalCounterTotals(keys: readonly string[]): Promise<Array<{ key: string; lifetime_ids: string; terminal_bytes: string }>>;
  /** The request id and state of the principal's requests among `requestIds`, without their payloads (repair/core.ts repairRequestId probes). */
  listRequestStates(principalKind: string, principalId: string, requestIds: readonly string[]): Promise<Array<{ request_id: string; state: RequestState }>>;

  /** The entity requests of the extractions whose input digests are `digests`, in `sourceIds` (repair failed-writes factExtractions). */
  listFactExtractionRequests(sourceIds: readonly string[], digests: readonly string[]): Promise<ExtractionRequestRow[]>;
  /** The id (as text) of the live page at `slug` in the source, or null (repair failed-writes factsRecovery). */
  readLivePageIdText(sourceId: string, slug: string): Promise<string | null>;
  /** The newest `facts-absorb` job under idempotency key `key`: its status and data, or null (repair failed-writes factsRecovery). */
  readFactsAbsorbRun(key: string): Promise<{ status: string; data: Record<string, unknown> } | null>;
  /** The uncompacted caller writes of `sourceIds` a writer guard or source drift refused, in sequence order, among the `replayable` operations (repair failed-writes lostCallerWrites). */
  listLostCallerWrites(sourceIds: readonly string[], replayable: readonly string[]): Promise<LostCallerWriteRow[]>;
  /** How many compacted receipts of `sourceIds` a guard or drift refused among `operations` (repair failed-writes lostCallerWrites). */
  countCompactedCallerRefusals(sourceIds: readonly string[], operations: readonly string[]): Promise<number>;
  /** Per (source, slug) among `slugs`: the newest committed removal (any of `removals`) and the newest committed write, as sequence text. */
  listCommittedSlugSpans(sourceIds: readonly string[], slugs: readonly string[], removals: readonly string[]): Promise<CommittedSlugSpan[]>;
  /** Per (source, slug, digest) among `slugs` and `digests`: the newest committed request's sequence text. */
  listCommittedDigestSpans(sourceIds: readonly string[], slugs: readonly string[], digests: readonly string[]): Promise<CommittedDigestSpan[]>;
  /** The request id and state of the requests among `requestIds`, any principal (repair failed-writes replay rounds). */
  listRequestStatesByIds(requestIds: readonly string[]): Promise<Array<{ request_id: string; state: string }>>;
  /** The knowledge revision (as text) of the live page at `slug` in the source, or null (repair failed-writes pageRevision). */
  readLivePageRevisionText(sourceId: string, slug: string): Promise<string | null>;
  /** The journal row with request id `requestId`, or null (repair failed-writes replayAttempt). */
  readWriteRequestRowByRequestId(requestId: string): Promise<WriteRequest | null>;
  /** Per (source, slug) of the requests `ids` name: how many requests came after the earliest of them (repair failed-writes supersessionBatches). */
  listLaterRequestCounts(ids: readonly string[]): Promise<Array<{ source_id: string; slug: string; later: number }>>;
  /** Whether the page at `slug` in the source was updated after `at`, or null when it does not exist (repair failed-writes verdicts). */
  readPageUpdatedAfter(sourceId: string, slug: string, at: string | Date): Promise<{ later: boolean } | null>;
  /** For each request in `ids`, the request that supersedes it first, with that request's state, operation and whether its digest matches (repair failed-writes verdicts). */
  listSupersedingRequests(ids: readonly string[]): Promise<SupersessionRow[]>;
  /** The request ids among `requestIds` the journal already holds (repair segmented-mirror apply). */
  listAdmittedRequestIds(requestIds: readonly string[]): Promise<string[]>;

  /** The query planner's `enable_nestloop` setting in force (repair attribution-backfill; a store with no planner has none and never asks). */
  readPlannerNestLoop(): Promise<string>;
  /** Turns the planner's nested loops off for the rest of the transaction (repair attribution-backfill). */
  disablePlannerNestLoop(): Promise<void>;
  /** Puts the planner's `enable_nestloop` back to `prior` for the rest of the transaction (repair attribution-backfill). */
  restorePlannerNestLoop(prior: string): Promise<void>;
  /** The source and slug of each `table` row in ids `first`..`last` of `sourceIds` that exactly one committed request proves and whose attribution is unset (repair attribution-backfill fillBatch). */
  listProvenAttributionBatch(table: AttributionTable, sourceIds: readonly string[], first: number, last: number): Promise<Array<{ source_id: string; slug: string }>>;
  /** Sets the attribution of those rows from the request that proves each, only while still unset; the ids it filled, ascending as the store answers (repair attribution-backfill fillBatch; run it in the batch's transaction). */
  fillProvenAttribution(table: AttributionTable, sourceIds: readonly string[], first: number, last: number): Promise<number[]>;

  /** The restored page a page-scope purge intent names (a recorded content hash, or with a ledger a recorded lifetime), the named slug first, or null (belief purge-mirror replay). */
  readReplayedPage(intent: { source_id: string; content_hashes?: readonly string[]; lifetimes: readonly string[]; slug?: string }, ledger: boolean): Promise<ReplayedPageRow | null>;
  /** Scopes the transaction's row-level writes to `sourceIds` (the restore replay's write guard); lasts to the end of the transaction. */
  setWriteSources(sourceIds: readonly string[]): Promise<void>;
  /** The live facts of the source with fingerprint `factHash` and `visibility`, for entity `subject` or every one when it is '*' (belief purge-mirror replay). */
  listFactsByFingerprint(sourceId: string, factHash: string, visibility: string, subject: string): Promise<PurgeFactRow[]>;
  /** The takes of the source's pages whose claim has fingerprint `claimHash`, for page `subject` or every one when it is '*' (belief purge-mirror replay). */
  listTakesByFingerprint(sourceId: string, claimHash: string, subject: string): Promise<PurgeTakeRow[]>;
  /** The pages of the source named by slug in `slugs` or by id in `pageIds`, with their revisions (belief purge-mirror replay). */
  listPagesBySlugsOrIds(sourceId: string, slugs: readonly string[], pageIds: readonly number[]): Promise<PurgePageRevisionRow[]>;
  /** The newest belief event of a fact fingerprint: its subject key, slug and page lifetime, or null (belief purge-mirror replay). */
  readKnownFactBeliefKey(sourceId: string, claimFp: string): Promise<KnownFactBeliefKey | null>;
  /** Whether a fact, take or page purge tombstone already carries request `requestId` (belief purge-mirror replay: the archive holds that purge). */
  hasPurgeTombstoneForRequest(requestId: string): Promise<boolean>;
  /** Whether the source incarnation has a coverage belief event (belief purge-mirror replay). */
  hasCoverageBeliefEvent(sourceId: string, incarnation: string): Promise<boolean>;
  /** Each source's newest `coverage.restored` belief event (belief readRestorePurgeReplay). */
  listRestoreCoverageEvents(): Promise<Array<{ source_id: string; cause: unknown; recorded_at: string }>>;
  /** Every fact purge tombstone that names a request (belief purgeLinesFromDatabase). */
  listFactPurgeTombstones(): Promise<Array<{ request: string; source_id: string; visibility: string; subject: string; fact_hash: string; at: string }>>;
  /** Every take purge tombstone that names a request (belief purgeLinesFromDatabase). */
  listTakePurgeTombstones(): Promise<Array<{ request: string; source_id: string; claim_hash: string; at: string }>>;
  /** Every page purge tombstone that names a request (belief purgeLinesFromDatabase). */
  listPagePurgeTombstones(): Promise<Array<{ request: string; source_id: string; slug: string; content_hash: string; at: string }>>;
  /** The incarnation of every source (belief purgeLinesFromDatabase). */
  listAllSourceIncarnations(): Promise<Array<{ id: string; incarnation: string }>>;
}
