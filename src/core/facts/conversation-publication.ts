/**
 * Receipted publication of conversation pages' derived facts on a managed
 * brain (wave 9 follow-ups, item 1), batched across pages (Decision 9:
 * batching, no migration).
 *
 * `gbrain extract-conversation-facts` replaces a page's
 * `cli:extract-conversation-facts*` rows with a fresh batch: the facts the
 * model extracted plus the page outcome (EXTRACTION_COMPLETE or
 * EXTRACTION_NOT_APPLICABLE). On a managed brain each page's batch is frozen
 * into a page entry, and one database-only `managed_maintenance_conversation_facts`
 * request carries the entries of up to BATCH_CAPS.pages pages (at most
 * BATCH_CAPS.factPages with extracted facts, at most BATCH_CAPS.bytes of
 * intent), so every row change commits in the same transaction as its
 * receipt while one request id and one receipt reservation cover many pages.
 * The request sits on ANCHOR_SLUG, a slug no page can hold (a dot-led
 * segment), so no single member page's revision gates the whole batch; the
 * member pages' keys are locked with it.
 *
 * Generation identity. A page entry belongs to one logical extraction
 * generation, keyed by the intent protocol, the source incarnation, the page
 * id, its revision and parser-input version token (sidecar bytes included),
 * the extractor version (`CONVERSATION_EXTRACTOR_VERSION`), the selectors
 * (`--since`, `--segment-limit`), the page's newest extractor row id and its
 * publication counter (`conversation_publication_clock`, migration v351):
 * every committed publication of the page advances the counter in its own
 * transaction, also one that changes no fact row (a claim narrowed to private
 * with no copy on the page, a claim skipped as a duplicate of another page's
 * row or under a purge tombstone), so every committed batch, an approved
 * repair or `--force` after a commit starts the next generation. An entry
 * also carries the counter it was read at (`publication_seq`), so one whose
 * selectors are too malformed to recompute its key is still skipped once a
 * later publication committed. A batch's request id is the digest of its
 * members' (generation, attempt) pairs; an id another write already holds,
 * or a receipt that lost its intent without committing, moves the batch to
 * its members' next attempt (#7516). Before a page's model work the run
 * consults the writer's unsettled and failed batch requests (loaded once per
 * run; compacted ones drop out):
 *   - a member of a still-unsettled batch (a crash after admission) waits for
 *     it and replays its receipt, with zero model calls;
 *   - a member of a batch that failed retryably is resubmitted from the stored
 *     entry in the next batch, still with zero model calls;
 *   - a member of a batch that failed deterministically (validation,
 *     authorization, size), or of MAX_GENERATION_ATTEMPTS failed batches, is
 *     blocked: no model call until the page changes.
 * Under the lock each member is rechecked on its own: a page that was
 * deleted, replaced, or whose extraction generation moved is skipped and
 * reported in the receipt (the next run extracts it again); a page whose rows
 * fail validation is blocked by a durable not-extractable outcome naming the
 * reason. Neither fails the batch. A committed partial entry (no outcome row)
 * is not a completed page.
 *
 * Apply re-pins source, page slug, source prefix and visibility from the
 * request, rechecks authority, page identity, revision and version token,
 * the embedding signature (vectors under another signature are dropped, the
 * rows embedded later like any unembedded fact) and entity merges, allocates
 * row numbers under the page lock, and fails the request when an insert is
 * lost.
 */
import { backgroundPaused, readBackgroundPauseShare } from '../persistence/admission-origin.ts';
import type { BrainEngine, NewFact } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { Page } from '../types.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import type { WriteRequest } from '../persistence/model.ts';
import type { FrozenExtractedFact } from '../persistence/facts-maintenance.ts';
import { getFactsExtractionModel, type FactEmbeddingSignature } from './extract.ts';
import { cronExcludedPageSql } from './conversation-noise-policy.ts';
import { ALL_FACT_KINDS } from '../engine.ts';
import { isTerminal } from '../persistence/model.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { ensureWellFormed } from '../text-safe.ts';
import { readFix } from '../ops/op-fix.ts';
import { authorizeStoredRequest, authorizeWrite } from '../persistence/authority.ts';
import { digest, jsonBytes } from '../persistence/digest.ts';
import { receiptReservation } from '../persistence/receipt-bytes.ts';
import { getWriteRequest, getWriteRequestById, intentDigest } from '../persistence/journal.ts';
import { isRetry, type RetryGate, type RetryReceipt } from './conversation-retry.ts';
import { setExtractionReceiptChecked } from '../extraction-watermark.ts';
import { journalLimitKey, oneYearCapacity, readJournalLimits } from '../persistence/limits.ts';
import { principalKey } from '../persistence/model.ts';
import { PERSISTENCE_IPC_MAX_BYTES } from '../persistence/ipc.ts';
import { resolveManagedFactsEmbedding } from '../persistence/facts-maintenance.ts';
import { maintenanceCallerPreflight, maintenancePreflight, submitDatabaseMaintenanceIntent, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { loadConfig } from '../config.ts';
import { waitForWrite } from '../persistence/service.ts';
import { catalogueError } from '../error-catalogue.ts';
import { claimMarks } from '../facts-fence.ts';
import { AUDIT_ROW_SOURCES, CONVERSATION_EXTRACTOR_VERSION, CONVERSATION_FACTS_SOURCE_PREFIX, NON_EXTRACTABLE_AUDIT_SOURCE, outcomeMarkerSql, TERMINAL_AUDIT_SOURCE, stampExtractorVersion } from './audit-sources.ts';
import { ALLOWED_TYPES, pageTypesForAllowed, type AllowedType } from './conversation-types.ts';
import { withWriteTrust } from '../persistence/context.ts';
import { conversationDerivation } from '../persistence/derived-facts.ts';
import { factsOthersState, forgetRestated, passOnDropped, saysThe } from './conversation-restatement.ts';
import { carryRestatements, recordRestatement } from './derivation-inputs.ts';
import { inheritRelinkedEntities, type RelinkCarryActiveScope } from './conversation-relink-carry.ts';
import { ownerOf, sourceIdentity } from './conversation-owner-guard.ts';
import { recordOwnerEntityChoice } from '../identity/owner-entity-record.ts';
import { recordReextractMemo } from './conversation-memo.ts';
import { tightenToStoredPage } from './visibility.ts';
import { recordTaintEdges } from '../trust/taint.ts';
import { applyGateDecision, derivedGateConfig, derivedGateInput } from '../trust/derived-gate.ts';
import { decideFactWrite, recordFlaggedRow } from '../write-gate-store.ts';
import { sourceWindowKey, type SourceWindow } from '../page-body/derivations.ts';
import { bytesToHex, clearWholePageProgress, hexToBytes, hydrateStagedFactRow, isValidStagedSegmentOutput, upsertWholePageDerivationsSafe, validateManagedSegmentsPublication, validateManagedWholePageProgress, WHOLE_PAGE_OCCURRENCE_ID, WHOLE_PAGE_PROGRESS_KIND, wholePageProgressDerivationInput, wholePageStagedDerivationInput, type BudgetCutPage, type ManagedWholePageProgress, type StagedSegmentEntry } from './conversation-page-progress.ts';
import { findCaptureDuplicate, type CaptureMatch } from './capture-dedup.ts';
import { pipelined } from '../page-state/transactions.ts';
import { normalizeSlot } from './slots.ts';
import { unbackedEntitySql, withdrawalCoversRowSql } from './withdrawal-schema.ts';
import { CONVERSATION_SLOT_SQL, valueHash } from '../chronicle/ontology.ts';

export const CONVERSATION_FACTS_INTENT = 'managed_maintenance_conversation_facts';
export const CONVERSATION_FACTS_PROTOCOL = 1;
export const CONVERSATION_FACTS_SEGMENTED_PROTOCOL = 2;
export { CONVERSATION_FACTS_SOURCE_PREFIX };
/** The request slug of every conversation-facts batch: a dot-led segment, which no page slug may have. */
export const ANCHOR_SLUG = '.maintenance/conversation-facts';
export const MAX_GENERATION_ATTEMPTS = 3;
/** Admission stops once the principal's outstanding requests, reserved receipt bytes or request ids reach this share of their limit. */
export const OUTSTANDING_ADMISSION_SHARE = 0.8;
/** Pages per batch request: at most `pages`, at most `factPages` carrying extracted facts, at most `bytes` of intent. */
export const DEFAULT_BATCH_CAPS = Object.freeze({ pages: 25, factPages: 10, bytes: 8 * 1024 * 1024 });
/** Rows per batch request, unless one page alone has more: other writes wait while a batch commits (#11880). */
const BATCH_FACTS = 100;
let batchCaps: { pages: number; factPages: number; bytes: number } = { ...DEFAULT_BATCH_CAPS };
/** Test seam: smaller batch caps (null restores the defaults). Returns the restore function. */
export function __setConversationBatchCapsForTests(caps: Partial<{ pages: number; factPages: number; bytes: number }> | null): () => void {
  const previous = batchCaps;
  batchCaps = caps ? { ...DEFAULT_BATCH_CAPS, ...caps } : { ...DEFAULT_BATCH_CAPS };
  return () => { batchCaps = previous; };
}
/** Facts per segment the extractor returns at most (extractFactsFromTurn's default maxFactsPerTurn). */
const MAX_FACTS_PER_SEGMENT = 10;
/** Upper bound for one frozen row without its vector: claim, context, provenance and JSON overhead. */
const ROW_BYTES = 4096;
/** One embedding dimension as JSON text ("-0.012345678901234567,"). */
const DIMENSION_BYTES = 24;

/**
 * Request error codes that fail the same way on every retry. `invalid_params`
 * is not one (#6500): the envelope validator refuses a batch that names a page
 * twice, which is the run's fault, never a member's, so the stored entries
 * resubmit (de-duplicated) and MAX_GENERATION_ATTEMPTS bounds a genuinely
 * malformed envelope.
 */
const DETERMINISTIC_CODES = new Set(['permission_denied', 'request_too_large', 'payload_too_large']);
/** Retryable codes whose stored entries are stale: the next attempt extracts again. */
const REEXTRACT_CODES = new Set(['embedding_configuration', 'revision_conflict', 'page_identity_changed', 'page_not_found']);
const OUTCOME_SOURCES = new Set([TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE]);

export type ConversationFactRow = NewFact & { row_num: number; source_markdown_slug: string };
/**
 * What a run saw of a page (#7013): every segment in scope (`full`), only the segments after `--since` (`window`, also
 * when `--segment-limit` stops it early, #9956), or fewer segments than in scope (`partial`: a `--segment-limit` cut
 * from the page's first segment, a page that changed during the run).
 */
export type ConversationScope = 'full' | 'window' | 'partial';
const SCOPES: ReadonlySet<string> = new Set<ConversationScope>(['full', 'window', 'partial']);
/**
 * A frozen row: no source, page or row number (the request pins them). Visibility is one per entry; a row carries
 * `visibility: 'private'` only when it is narrower than its world entry (a claim the speaker asked to keep quiet), and
 * no other value. A binary that predates the key publishes such a row at the entry's visibility, as before.
 */
export type FrozenConversationFact = Omit<FrozenExtractedFact, 'visibility' | 'entity_inferred'> & { visibility?: 'private' };

/** One page's frozen batch inside a batch request. */
export interface ConversationPageEntry {
  slug: string;
  page_id: number;
  expected_revision: string;
  version_token: string;
  extractor_version: number;
  generation: string;
  attempt: number;
  selectors: { since: string | null; segment_limit: number };
  /** The page's publication counter the generation was keyed on; absent on entries frozen before it. */
  publication_seq?: number;
  /** True when the entry carries the page outcome (EXTRACTION_COMPLETE / EXTRACTION_NOT_APPLICABLE). */
  complete: boolean;
  /** What the run saw of the page (#7013); absent on entries frozen before it (`applyEntry` derives it from the outcome and selectors). */
  scope?: ConversationScope;
  /** The extraction model, stored in each row's `write_origin.model`; absent on entries frozen before it. */
  model?: string;
  /** The checkpoint end of the newest extracted segment, echoed in the receipt. */
  newest_end: string | null;
  visibility: 'private' | 'world';
  embedding: FactEmbeddingSignature | null;
  rows: FrozenConversationFact[];
  /** Optional window anchoring for whole-page incremental checkpointing and resumed completion (#12034). */
  segments?: ConversationSegmentsPublication;
  /** Optional whole-page progress row mutation applied atomically under the page lock (#12034). */
  progress?: ManagedWholePageProgress;
}

export interface ConversationFactsIntent extends Record<string, unknown> {
  kind: typeof CONVERSATION_FACTS_INTENT;
  protocol: number;
  expected_revision: null;
  pages: ConversationPageEntry[];
}

/** One member's result in a committed batch receipt. */
export interface ConversationPageResult {
  slug: string;
  generation: string;
  status: 'committed' | 'skipped' | 'blocked';
  reason?: string;
  deleted: number;
  facts_inserted: number;
  /** #7438: extracted claims left out because they match a purge tombstone. */
  facts_skipped_purged?: number;
  /** Extracted claims left out because the same words were forgotten in this source. */
  facts_skipped_withdrawn?: number;
  page_outcome: 'complete' | 'non_extractable' | null;
  newest_end: string | null;
  /** True when this committed entry was a mid-page partial progress checkpoint (#12034), not a completed page. */
  partial_progress?: boolean;
  /** True when an all-declined managed page cleared its partial progress row without completing (#12034). */
  progress_cleared?: boolean;
  /** True when a partial progress upsert was refused by an active derivation purge sweep without completing (#12034). */
  progress_unsaved?: boolean;
}

/** `seq`: the page's publication counter the key covers (absent on a Generation built without one). */
export interface Generation { key: string; revision: string; pageId: number; seq?: number }

const receiptFix = (requestId: string) => readFix('Reads the conversation facts request\'s durable receipt: its state, outcome and recorded error, read-only.',
  { argv: ['gbrain', 'write-request', '--', requestId] });

async function readNewestConversationFactId(db: BrainEngine, sourceId: string, slug: string): Promise<number | null> {
  const [base] = await db.executeRaw<{ id: number | string | null }>(
    `SELECT max(id) AS id FROM (SELECT id FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%'
      AND (expired_at IS NULL OR row_num IS NOT NULL) OFFSET 0) page`,
    [sourceId, slug]);
  return base?.id == null ? null : Number(base.id);
}

/**
 * The page's publication counter: 0 before its first committed publication. The newest row id alone missed a
 * publication that inserts no row (a partial entry narrowing a claim to private, a claim skipped as a duplicate of
 * another page's private copy or under a private-only purge tombstone), so an older entry frozen at the same
 * generation published the claim world.
 */
async function readConversationPublicationSeq(db: BrainEngine, pageId: number): Promise<number> {
  const [clock] = await db.executeRaw<{ seq: number | string }>(
    'SELECT seq FROM conversation_publication_clock WHERE page_id=$1', [pageId]);
  return clock ? Number(clock.seq) : 0;
}

/**
 * Advances the page's publication counter inside the publication's transaction, under the page lock (page ids are
 * never reused, and the counter row goes with its page).
 */
export async function bumpConversationPublicationSeq(tx: BrainEngine, sourceId: string, slug: string): Promise<void> {
  await tx.executeRaw(`INSERT INTO conversation_publication_clock (page_id, seq) SELECT id, 1 FROM pages WHERE source_id=$1 AND slug=$2
    ON CONFLICT (page_id) DO UPDATE SET seq = conversation_publication_clock.seq + 1`, [sourceId, slug]);
}

function conversationGenerationKey(input: {
  sourceIncarnation: string; pageId: number; revision: string; versionToken: string;
  extractorVersion: number; since: string | null; segmentLimit: number; baseFactId: number | null; publicationSeq: number;
}): string {
  return digest(['conversation-facts', CONVERSATION_FACTS_PROTOCOL, input.sourceIncarnation, input.pageId, input.revision,
    input.versionToken, input.extractorVersion, input.since, input.segmentLimit, input.baseFactId, input.publicationSeq]);
}

/** The page's generation as it is now; throws `revision_conflict` when it moved since the caller read it. */
export async function conversationGeneration(engine: BrainEngine, authority: MaintenanceAuthority,
  input: { slug: string; page: Page; versionToken: string; since: string | null; segmentLimit: number }): Promise<Generation> {
  const sourceId = authority.writer.sourceId;
  const snapshot = await engine.readPageSnapshot(input.slug, { sourceId });
  if (!snapshot || snapshot.page.id !== input.page.id || snapshot.page.knowledge_revision !== input.page.knowledge_revision) {
    throw opError('revision_conflict', 'The conversation page changed before extraction started; nothing was submitted.',
      `Page ${input.slug} in source ${sourceId} changed or was replaced after it was read, so no model work ran for it. The next run extracts the current page.`);
  }
  const seq = await readConversationPublicationSeq(engine, snapshot.page.id);
  const key = conversationGenerationKey({
    sourceIncarnation: authority.writer.sourceIncarnation, pageId: snapshot.page.id, revision: snapshot.revision,
    versionToken: input.versionToken, extractorVersion: CONVERSATION_EXTRACTOR_VERSION, since: input.since,
    segmentLimit: input.segmentLimit, baseFactId: await readNewestConversationFactId(engine, sourceId, input.slug), publicationSeq: seq,
  });
  return { key, revision: snapshot.revision, pageId: snapshot.page.id, seq };
}

function batchRequestId(sourceIncarnation: string, pages: ReadonlyArray<Pick<ConversationPageEntry, 'generation' | 'attempt'>>): string {
  const h = digest(['conversation-facts-batch-v1', sourceIncarnation, pages.map(p => `${p.generation}:${p.attempt}`).sort()]);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * #7516: the batch at the first attempt, from its members' own upward, whose request id is unspent: unused, or used by
 * this very batch (a replay) whose receipt still holds its intent or committed. A receipt without its intent (a
 * purged_content refusal the journal redacts, retention compaction) takes its members' attempt history with it, so
 * startManagedPage can derive an attempt whose id admission would refuse as idempotency_conflict or answer with the
 * compacted failure, on every run. Each step raises every member's attempt by one, and the journal's rows are finite.
 */
async function unspentBatch(engine: BrainEngine, authority: MaintenanceAuthority, pages: ConversationPageEntry[]): Promise<{ intent: ConversationFactsIntent; requestId: string }> {
  const { principal, sourceId, sourceIncarnation } = authority.writer;
  for (let raise = 0; ; raise++) {
    const members = pages.map(entry => ({ ...entry, attempt: entry.attempt + raise }));
    const protocol = members.some(entry => entry.segments !== undefined || entry.progress !== undefined)
      ? CONVERSATION_FACTS_SEGMENTED_PROTOCOL
      : CONVERSATION_FACTS_PROTOCOL;
    const intent: ConversationFactsIntent = { kind: CONVERSATION_FACTS_INTENT, protocol, expected_revision: null, pages: members };
    const requestId = batchRequestId(sourceIncarnation, members);
    const [spent] = await engine.executeRaw<{ request_id: string }>(`SELECT request_id::text AS request_id FROM persistence_requests
      WHERE principal_kind=$1 AND principal_id=$2 AND request_id=$3::uuid AND (digest<>$4 OR (compacted AND state<>'committed'))`,
    [principal.kind, principal.id, requestId, intentDigest({ operation: 'submit_job', sourceId, slug: ANCHOR_SLUG, callerIntent: intent })]);
    if (!spent) return { intent, requestId };
    log(`batch request ${spent.request_id} already belongs to another or a compacted write; publishing the batch at its members' next attempt`);
  }
}

/** What this writer's unsettled and failed batch requests say about one generation. */
interface GenerationHistory {
  /** An admitted batch that has not settled yet. */
  pending: { id: string; attempt: number } | null;
  /**
   * Failed batches holding this generation: their row id, error code, the member's attempt, and whether the batch held
   * this generation alone (GBRA-130 A-51: only then is a deterministic code this page's own).
   */
  failed: Array<{ id: string; requestId: string; code: string; attempt: number; alone: boolean }>;
}

/**
 * The writer's unsettled and failed (not yet compacted) conversation-facts
 * batches of this source, by member generation. One read per run: the
 * request slug is the anchor, so only these batches are read, and only their
 * members' keys leave the database.
 */
export async function loadGenerationIndex(engine: BrainEngine, authority: MaintenanceAuthority): Promise<Map<string, GenerationHistory>> {
  const rows = await engine.executeRaw<{ id: string; request_id: string; state: string; error_code: string | null; members: Array<{ generation: string; attempt: number }> | null }>(
    `SELECT r.id::text AS id, r.request_id::text AS request_id, r.state, r.error_code,
            (SELECT jsonb_agg(jsonb_build_object('generation', p->>'generation', 'attempt', (p->>'attempt')::int)) FROM jsonb_array_elements(r.intent->'pages') p) AS members
       FROM persistence_requests r
      WHERE r.principal_kind=$1 AND r.principal_id=$2 AND r.source_id=$3 AND r.slug=$4 AND r.operation='submit_job'
        AND r.state<>'committed' AND NOT r.compacted
      ORDER BY r.sequence`,
  [authority.writer.principal.kind, authority.writer.principal.id, authority.writer.sourceId, ANCHOR_SLUG]);
  const index = new Map<string, GenerationHistory>();
  for (const row of rows) {
    // One history entry per DISTINCT request (#6500): an envelope that listed a
    // generation several times failed once, not once per member, so it counts
    // once toward MAX_GENERATION_ATTEMPTS; the member attempt is the largest.
    const attempts = new Map<string, number>();
    for (const member of row.members ?? []) attempts.set(member.generation, Math.max(attempts.get(member.generation) ?? 0, Number(member.attempt)));
    for (const [generation, attempt] of attempts) {
      const history = index.get(generation) ?? { pending: null, failed: [] };
      if (!isTerminal(row as unknown as WriteRequest)) history.pending = { id: row.id, attempt };
      else history.failed.push({ id: row.id, requestId: row.request_id, code: row.error_code ?? row.state, attempt, alone: attempts.size === 1 });
      index.set(generation, history);
    }
  }
  return index;
}

/** The stored entry of `generation` in the failed batch `id`, for a resubmission without model work. */
async function storedEntry(engine: BrainEngine, id: string, generation: string): Promise<ConversationPageEntry | null> {
  const [row] = await engine.executeRaw<{ entry: ConversationPageEntry | null }>(`SELECT p AS entry FROM persistence_requests r, jsonb_array_elements(r.intent->'pages') p
    WHERE r.id=$1::uuid AND NOT r.compacted AND p->>'generation'=$2 LIMIT 1`, [id, generation]);
  return row?.entry && Array.isArray(row.entry.rows) ? row.entry : null;
}
/** The largest frozen batch `segments` segments can produce, in intent bytes. */
export function estimateConversationIntentBytes(segments: number, embedding: FactEmbeddingSignature | null): number {
  const perRow = ROW_BYTES + (embedding ? embedding.dimensions * DIMENSION_BYTES : 0);
  return 16_384 + (segments * MAX_FACTS_PER_SEGMENT + 1) * perRow;
}

/** The byte ceiling one conversation facts request may carry on this brain. */
export async function conversationIntentByteLimit(engine: BrainEngine): Promise<number> {
  const limits = await readJournalLimits(engine);
  return Math.min(limits.principalIntentBytes, limits.brainIntentBytes, PERSISTENCE_IPC_MAX_BYTES);
}

/**
 * Before model work: stop admitting once this writer's outstanding requests
 * pass OUTSTANDING_ADMISSION_SHARE of their limit (`maintenance_backpressure`,
 * retryable: they settle), or its reserved receipt bytes or permanent request
 * ids would pass the background pause line (`write_capacity_backpressure`,
 * host-only, A5): the writer is the local CLI principal the user's own CLI
 * writes share, so the rest stays theirs. Reserved receipt bytes free only
 * when receipts compact, request ids never. `needed` is the run's planned
 * batch requests up front, 1 before each new batch.
 */
export async function assertConversationAdmissionHeadroom(engine: BrainEngine, authority: MaintenanceAuthority, needed = 1): Promise<void> {
  const limits = await readJournalLimits(engine);
  const [counter] = await engine.executeRaw<{ outstanding_count: number | string; terminal_bytes: number | string; lifetime_ids: number | string }>(
    'SELECT outstanding_count, terminal_bytes, lifetime_ids FROM persistence_counters WHERE key=$1', [principalKey(authority.writer.principal)]);
  const sourceId = authority.writer.sourceId;
  const outstanding = Number(counter?.outstanding_count ?? 0);
  if (outstanding >= Math.max(1, Math.floor(limits.principalOutstanding * OUTSTANDING_ADMISSION_SHARE))) {
    throw catalogueError('maintenance_backpressure',
      `Conversation fact extraction stopped admitting: ${outstanding} of this writer's ${limits.principalOutstanding} outstanding requests are still pending.`,
      `Let the pending requests settle (gbrain sources writer status --source ${sourceId} --json shows them; a resident gbrain serve or the next CLI run publishes them), then rerun the same command. Pages already published keep their facts.`);
  }
  // #6696 (A5): the cumulative caps follow the background pause, with the host-only, resource-specific fix: waiting frees no request id.
  const pause = await readBackgroundPauseShare(engine);
  const reservation = receiptReservation({ authority: authority.writer });
  const key = principalKey(authority.writer.principal);
  for (const r of [
    { resource: 'terminal_bytes' as const, setting: 'principalTerminalBytes' as const, used: Number(counter?.terminal_bytes ?? 0), per: reservation },
    { resource: 'lifetime_ids' as const, setting: 'principalLifetimeIds' as const, used: Number(counter?.lifetime_ids ?? 0), per: 1 },
  ]) {
    const limit = limits[r.setting];
    const ceiling = Math.floor(limit * pause);
    if (r.used + needed * r.per <= ceiling) continue;
    const room = Math.max(0, Math.floor((ceiling - r.used) / r.per)) * batchCaps.factPages;
    throw backgroundPaused(key, r.resource, r.used, limit, pause, journalLimitKey(r.setting),
      await oneYearCapacity(engine, key, r.resource === 'lifetime_ids' ? 'LifetimeIds' : 'TerminalBytes', r.used, limit), {
        what: `Conversation fact extraction stopped before admitting ${needed > 1 ? `${needed} planned` : 'the next'} request(s)`,
        alternative: room > 0 ? `A smaller batch fits: gbrain extract-conversation-facts --source-id ${authority.writer.sourceId} --limit ${room}.` : undefined });
  }
}

/**
 * The batch requests a run plans: its pages (the named pages, or every page
 * of the conversation types, `opts.types` else all, that has no active
 * outcome yet; `--force`: every such page; capped by `--limit`), counted as
 * fact pages, BATCH_CAPS.factPages per request.
 */
async function plannedAdmissions(engine: BrainEngine, sourceId: string,
  opts: AdmissionOptions): Promise<number> {
  const requests = (pages: number) => Math.max(1, Math.ceil(pages / batchCaps.factPages));
  if (opts.slugs && (!opts.isPaused || opts.force)) return requests(opts.slugs.length);
  if (opts.slug) return 1;
  const allowJobs = opts.allowedCronJobs ? [...opts.allowedCronJobs] : [];
  const [row] = await engine.executeRaw<{ n: number | string; paused: string[] | null }>(
    `SELECT count(*)::int AS n, array_agg(p.slug) FILTER (WHERE s.input_truncated->>'kind'='extraction_retry_paused') AS paused
    FROM pages p LEFT JOIN page_extraction_state s ON s.page_id=p.id AND s.pipeline='conversation_facts'
    WHERE p.source_id=$1 AND p.deleted_at IS NULL AND
      (CASE WHEN $8::text[] IS NOT NULL THEN p.slug=ANY($8::text[]) ELSE p.type=ANY($2::text[])
      AND ${cronExcludedPageSql('p', '$6', '$7')}
      AND ($3::boolean OR NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id=p.source_id AND f.source_markdown_slug=p.slug
        AND f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND f.source IN ($4,$5) AND f.expired_at IS NULL)) END)`,
  [sourceId, pageTypesForAllowed(opts.types ?? ALLOWED_TYPES), opts.force === true, TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE, opts.excludeCron === true, allowJobs, opts.slugs ?? null]);
  let active = 0;
  if (!opts.force && opts.isPaused) {
    for (const slug of row?.paused ?? []) if (await opts.isPaused(slug)) active++;
  }
  const backlog = opts.retryPaused ? active : Number(row?.n ?? 0) - active;
  return requests(opts.limit ? Math.min(opts.limit, backlog) : backlog);
}

function freezeRow(row: ConversationFactRow, entryVisibility: 'private' | 'world'): FrozenConversationFact {
  return {
    ...(row.visibility === 'private' && entryVisibility === 'world' && !OUTCOME_SOURCES.has(row.source) ? { visibility: 'private' as const } : {}),
    fact: row.fact, kind: row.kind ?? 'fact', entity_slug: row.entity_slug ?? null, context: row.context ?? null,
    valid_from: row.valid_from ? row.valid_from.toISOString() : null, valid_until: row.valid_until ? row.valid_until.toISOString() : null,
    source: row.source, source_session: row.source_session ?? null, confidence: row.confidence ?? 1.0,
    notability: row.notability ?? 'medium', embedding: row.embedding ? Array.from(row.embedding) : null,
    embedding_model: row.embedding ? row.embedding_model ?? null : null,
    claim_metric: row.claim_metric ?? null, claim_value: row.claim_value ?? null, claim_unit: row.claim_unit ?? null,
    claim_period: row.claim_period ?? null, event_type: row.event_type ?? null, attributed_to: row.attributed_to ?? null,
    ...(row.dimension ? { dimension: row.dimension, value: row.value ?? null } : {}),
  };
}


/** Freezes one page's rows into its entry for one generation attempt. */
export async function buildConversationPage(engine: BrainEngine, config: GBrainConfig,
  input: { slug: string; generation: Generation; attempt: number; versionToken: string; since: string | null; segmentLimit: number; scope?: ConversationScope },
  rows: ConversationFactRow[], opts: { newestEnd: string | null; visibility: 'private' | 'world'; segments?: ConversationSegmentsPublication; progress?: ManagedWholePageProgress }): Promise<ConversationPageEntry> {
  // Vectors freeze only under the brain's current facts embedding signature; any other
  // vector is dropped and its row is embedded later, as an unembedded fact is.
  const signature = rows.some(row => row.embedding) ? await resolveManagedFactsEmbedding(engine, config) : null;
  const keep = (row: ConversationFactRow) => !!signature && !!row.embedding && row.embedding.length === signature.dimensions
    && (!row.embedding_model || row.embedding_model === signature.model);
  return {
    slug: input.slug, page_id: input.generation.pageId, expected_revision: input.generation.revision, version_token: input.versionToken,
    extractor_version: CONVERSATION_EXTRACTOR_VERSION, generation: input.generation.key, attempt: input.attempt,
    ...(input.generation.seq !== undefined ? { publication_seq: input.generation.seq } : {}),
    selectors: { since: input.since, segment_limit: input.segmentLimit }, complete: rows.some(row => OUTCOME_SOURCES.has(row.source)), scope: input.scope,
    model: await getFactsExtractionModel(engine), newest_end: opts.newestEnd, visibility: opts.visibility, embedding: signature,
    rows: rows.map(row => freezeRow(keep(row) ? { ...row, embedding_model: signature!.model } : { ...row, embedding: null }, opts.visibility)),
    ...(opts.segments ? { segments: opts.segments } : {}),
    ...(opts.progress ? { progress: opts.progress } : {}),
  };
}

/**
 * Submits one batch request carrying `pages` and returns its committed
 * receipt (`pages`: one ConversationPageResult per member). A request still
 * pending after the job's wait throws `write_pending`.
 */
export async function submitConversationPages(engine: BrainEngine, authority: MaintenanceAuthority, pages: ConversationPageEntry[]): Promise<Record<string, unknown>> {
  const { intent, requestId } = await unspentBatch(engine, authority, pages);
  const limit = await conversationIntentByteLimit(engine);
  const bytes = jsonBytes(intent);
  if (bytes > limit) {
    throw opError('request_too_large', 'The frozen fact batch exceeds the request size limit; the pages\' prior facts were kept.',
      `The batch of ${pages.map(p => p.slug).join(', ')} is ${bytes} bytes, over the ${limit}-byte limit for one request, so nothing was submitted. Narrow the run with --segment-limit, or raise persistence.limits.principal_intent_bytes (the user's call).`);
  }
  return submitDatabaseMaintenanceIntent(engine, authority, ANCHOR_SLUG, intent, requestId);
}

function invalid(row: WriteRequest, cause: string): OperationError {
  return opError('invalid_params', 'The conversation facts request is malformed.',
    `Request ${row.request_id} in source ${row.source_id} ${cause}, so nothing changed. Run gbrain extract-conversation-facts --source-id ${row.source_id} again; its pages submit fresh batches.`,
    { fix: receiptFix(row.request_id) });
}

/** The batch envelope; a malformed envelope fails the whole request (deterministic). */
function validateIntent(row: WriteRequest): ConversationFactsIntent {
  const p = row.intent as ConversationFactsIntent | null;
  const supportedProtocol = p?.protocol === CONVERSATION_FACTS_PROTOCOL || p?.protocol === CONVERSATION_FACTS_SEGMENTED_PROTOCOL;
  if (!p || p.kind !== CONVERSATION_FACTS_INTENT || !supportedProtocol) throw invalid(row, 'carries a protocol this gbrain version does not publish (likely queued by another release)');
  if (row.slug !== ANCHOR_SLUG || row.page_id !== null || !Array.isArray(p.pages) || !p.pages.length) throw invalid(row, 'does not carry a batch of pages');
  if (p.protocol === CONVERSATION_FACTS_PROTOCOL && p.pages.some(entry => entry?.segments !== undefined || entry?.progress !== undefined)) {
    throw invalid(row, 'carries segmented or progress fields under protocol 1');
  }
  const slugs = p.pages.map(entry => entry?.slug);
  if (slugs.some(slug => typeof slug !== 'string' || !slug || slug === ANCHOR_SLUG) || new Set(slugs).size !== slugs.length) throw invalid(row, 'names a page twice or names no page');
  return p;
}

/** Why one member's frozen rows cannot be published, or null when they can. Deterministic: a retry fails the same way. */
function entryProblem(entry: ConversationPageEntry): string | null {
  if (!Array.isArray(entry.rows) || typeof entry.version_token !== 'string' || typeof entry.generation !== 'string' || !Number.isSafeInteger(Number(entry.page_id))) {
    return 'the entry does not name its page, version and rows';
  }
  if (entry.visibility !== 'private' && entry.visibility !== 'world') return 'it names an unknown fact visibility';
  if (entry.scope !== undefined && !SCOPES.has(entry.scope)) return 'it names an unknown extraction scope';
  const outcomeIndexes = new Set<number>();
  entry.rows.forEach((fact, idx) => { if (OUTCOME_SOURCES.has(fact.source)) outcomeIndexes.add(idx); });
  if (entry.segments !== undefined) {
    const hasTerminal = entry.rows.some(fact => fact.source === TERMINAL_AUDIT_SOURCE);
    const segProblem = validateManagedSegmentsPublication(entry.segments, entry.rows.length, {
      allowLive: entry.complete && hasTerminal && entry.scope === 'full' && entry.selectors.since === null && entry.progress?.action !== 'upsert',
      outcomeRowIndexes: outcomeIndexes,
    });
    if (segProblem) return segProblem;
  }
  if (entry.progress !== undefined) {
    const progProblem = validateManagedWholePageProgress(entry.progress, entry.complete, entry.version_token, {
      rowCount: entry.rows.length,
      hasSegments: entry.segments !== undefined,
    });
    if (progProblem) return progProblem;
  }
  const outcomes = entry.rows.filter(fact => OUTCOME_SOURCES.has(fact.source));
  if (outcomes.length !== (entry.complete ? 1 : 0)) return entry.complete ? 'it does not carry exactly one page outcome' : 'it carries a page outcome in a partial batch';
  for (const fact of entry.rows) {
    if (typeof fact.fact !== 'string' || !fact.fact.trim() || typeof fact.source !== 'string' || !fact.source.startsWith(CONVERSATION_FACTS_SOURCE_PREFIX)
      || !ALL_FACT_KINDS.includes((fact.kind ?? 'fact') as never) || (fact.source_session != null && !String(fact.source_session).startsWith(CONVERSATION_FACTS_SOURCE_PREFIX))
      || (fact.valid_from != null && Number.isNaN(Date.parse(fact.valid_from))) || (fact.valid_until != null && Number.isNaN(Date.parse(fact.valid_until)))) {
      return 'a row falls outside the conversation extractor\'s provenance or fact kinds';
    }
    if (OUTCOME_SOURCES.has(fact.source) && fact.source_session !== `${fact.source}:${entry.slug}:${entry.version_token}`) return 'it carries an outcome for another page version';
    if ((fact.dimension != null && typeof fact.dimension !== 'string') || (fact.value != null && typeof fact.value !== 'string')) return 'a row carries a malformed slot';
    if (Object.hasOwn(fact, 'visibility') && fact.visibility !== 'private') return 'a row names a fact visibility other than private';
    if (fact.embedding && (!entry.embedding || fact.embedding.length !== entry.embedding.dimensions || !fact.embedding.every(Number.isFinite))) {
      return 'a vector does not match its embedding signature';
    }
  }
  return null;
}
/** Canonical slugs for entity slugs that became aliases of a live page since extraction. */
async function mergedEntities(tx: BrainEngine, sourceId: string, slugs: string[]): Promise<Map<string, string>> {
  if (!slugs.length) return new Map();
  const rows = await tx.executeRaw<{ alias_slug: string; canonical_slug: string }>(`SELECT a.alias_slug, a.canonical_slug FROM slug_aliases a
    WHERE a.source_id=$1 AND a.alias_slug=ANY($2::text[])
      AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=a.source_id AND p.slug=a.alias_slug AND p.deleted_at IS NULL)
      AND EXISTS (SELECT 1 FROM pages c WHERE c.source_id=a.source_id AND c.slug=a.canonical_slug AND c.deleted_at IS NULL)`, [sourceId, [...new Set(slugs)]]);
  return new Map(rows.map(row => [row.alias_slug, row.canonical_slug]));
}

type UnnumberedFact = Omit<ConversationFactRow, 'row_num' | 'source_markdown_slug'>;

/**
 * A segmented page's incremental publication (wave-b spec 8.2, PR 4): `windows[i]` anchors `rows[i]` (facts.source_window;
 * null for an outcome row). Facts are deleted only by exact window key: `replace` (windows extracted again: their prior
 * facts give way to the new rows) and the destination of a move (the reused facts stand for it); a fully settled page
 * also passes `live`, and every conversation fact whose window key is not in it (and every unanchored one, from older
 * full-pass runs) is cleared. Any other publication only adds and replaces.
 */
export interface ConversationSegmentsPublication {
  windows: ReadonlyArray<SourceWindow | null>;
  /** Facts re-anchored, not re-extracted (ids unchanged): the same rendered window under the same context has another key now. */
  moves: ReadonlyArray<{ from: string; to: SourceWindow }>;
  replace: readonly string[];
  live: readonly string[] | null;
  /** Whole-page non-`--since` checkpoints carry free relinks/promotes from all active page rows (#6764, #9906, #12034). */
  relink_carry_all?: boolean;
  /** True when an earlier partial checkpoint of this page hit a write-gate hold/reject (#7013, #12034). */
  prior_gate_blocked?: boolean;
  /** Keep same-page capture deduplication active when prior unanchored rows of this page are not being retired (#12034). */
  dedup_same_page?: boolean;
}

const STAMP_BATCH_ROWS = 1000;
const WINDOW_KEY_SQL = `(f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha')`;

/**
 * Re-anchors the page's extractor facts of each `from` window key to its `to` window (ids unchanged) in one statement, so
 * a chain of moves among windows of the same text applies at once; the facts a destination key held beforehand (another
 * context's, or left by an earlier run) are cleared first, so a key never holds two batches.
 */
async function moveSourceWindows(tx: BrainEngine, sourceId: string, slug: string, moves: ConversationSegmentsPublication['moves']): Promise<number> {
  if (!moves.length) return 0;
  const sources = new Set(moves.map(m => m.from));
  const displaced = moves.map(m => sourceWindowKey(m.to)).filter(key => !sources.has(key));
  const cleared = displaced.length ? await clearConversationFacts(tx, sourceId, slug, { keys: displaced, keep: false, unanchored: false }) : 0;
  await tx.moveConversationSourceWindows(sourceId, slug, moves);
  return cleared;
}

/** Anchors freshly inserted facts to their windows, in bounded batches; one JSON bind per batch, so JSONB stays an object. */
async function stampSourceWindows(tx: BrainEngine, ids: readonly number[], windows: ReadonlyArray<SourceWindow | null>): Promise<void> {
  const pairs = ids.flatMap((id, i) => windows[i] ? [{ id, w: windows[i] }] : []);
  for (let i = 0; i < pairs.length; i += STAMP_BATCH_ROWS) {
    await tx.stampConversationSourceWindows(pairs.slice(i, i + STAMP_BATCH_ROWS));
  }
}

/**
 * One page's extractor rows published under its lock, shared by the managed
 * apply and the unmanaged writer. Fact rows pass the write gate at the page's
 * derived tier (#5575 I2/B3); outcome rows are not gated. #7013: only a
 * complete replacement (`full` scope, none held or rejected by the gate, and
 * at least one fact that is stored: not withdrawn, purged, superseded or a
 * copy of another page's fact) retires the prior batch (`replaceConversationFacts`),
 * or any replacement of a page with no active extractor facts. Otherwise the
 * prior facts stay: the outcome replaces the page's prior outcome rows, so
 * the page is not paid for again, a `window` run's facts (a `--since` start,
 * stopped early by `--segment-limit` or not) are added beside the prior ones,
 * and a partial run's facts are not published over them.
 * #7043: a fact an active row of the source already states is not stored
 * again (the capture lane's fingerprint, entity and visibility rule with no
 * time bound); the page's own rows a replacement clears do not count. A slot
 * fact whose value differs from the slot's latest value at its date is a
 * change (GBRA-574 B2: a return to an earlier value) and is stored.
 */
/**
 * Pre-check write-gate on staged off-table replacement rows (#7013, #12034):
 * records hold/reject decisions once without touching the live `facts` table
 * or duplicating `flag` records (which are recorded on final atomic publish).
 */
/**
 * Filter off-table staged replacement segments against `fact_purges` tombstones of either visibility (#7438, #12034),
 * after entity-merge and carried-relink resolution, so purged claims are never written into
 * `page_segment_derivations.output` or managed `persistence_requests.intent`.
 */
export async function filterPurgedStagedSegments(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  stagedSegments: readonly StagedSegmentEntry[],
  entryVisibility?: 'private' | 'world',
): Promise<{ segments: StagedSegmentEntry[]; countByOrdinal: Map<number, number>; purged: number }> {
  const countByOrdinal = new Map<number, number>();
  const flat: Array<{ segIdx: number; rowIdx: number; row: StagedSegmentEntry['rows'][number] }> = [];
  for (let s = 0; s < stagedSegments.length; s++) {
    const seg = stagedSegments[s]!;
    countByOrdinal.set(seg.ordinal, seg.rows.length);
    for (let r = 0; r < seg.rows.length; r++) flat.push({ segIdx: s, rowIdx: r, row: seg.rows[r]! });
  }
  if (!flat.length) return { segments: [], countByOrdinal, purged: 0 };
  const merges = await mergedEntities(tx, sourceId, flat.map((f) => f.row.entity_slug).filter((s): s is string => !!s));
  const hydrated = flat.map((f, i) => {
    const row = hydrateStagedFactRow(f.row, slug, i, entryVisibility);
    return { ...row, entity_slug: row.entity_slug ? merges.get(row.entity_slug) ?? row.entity_slug : null };
  });
  const relinked = await inheritRelinkedEntities(tx, sourceId, slug, hydrated, { activeScope: { kind: 'all' } });
  const matches = await tx.executeRaw<{ ord: number | string }>(
    `SELECT n.ord FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS n(fact, entity_slug, ord)
     WHERE EXISTS (SELECT 1 FROM fact_purges p WHERE p.source_id=$1
       AND (p.subject IN ('*', n.entity_slug) OR n.entity_slug IS NULL OR ${unbackedEntitySql('n', '$1')}) AND p.fact_hash=gbrain_fact_fingerprint(n.fact))`,
    [
      sourceId,
      relinked.map((r) => ensureWellFormed(r.fact)),
      relinked.map((r) => (r.entity_slug ? ensureWellFormed(r.entity_slug) : null)),
    ],
  );
  const purgedSet = new Set(matches.map((m) => Number(m.ord) - 1));
  if (!purgedSet.size) return { segments: [...stagedSegments], countByOrdinal, purged: 0 };
  const keptBySeg = stagedSegments.map(() => [] as StagedSegmentEntry['rows']);
  for (let i = 0; i < flat.length; i++) {
    if (!purgedSet.has(i)) keptBySeg[flat[i]!.segIdx]!.push(flat[i]!.row);
  }
  const keptSegments: StagedSegmentEntry[] = [];
  for (let s = 0; s < stagedSegments.length; s++) {
    const seg = stagedSegments[s]!;
    const rows = keptBySeg[s]!;
    countByOrdinal.set(seg.ordinal, rows.length);
    if (rows.length > 0) keptSegments.push({ ordinal: seg.ordinal, sha: seg.sha, rows });
  }
  return { segments: keptSegments, countByOrdinal, purged: purgedSet.size };
}

function conversationGatePayload(row: UnnumberedFact): Record<string, unknown> {
  const { row_num: _rowNum, source_markdown_slug: _sourceMarkdownSlug, ...rest } = row as UnnumberedFact & { row_num?: unknown; source_markdown_slug?: unknown };
  return { ...rest, embedding: null };
}

export async function checkStagedWriteGate(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  rows: readonly UnnumberedFact[],
  requestId?: string,
): Promise<{ blocked: boolean; keptPrivateFacts: string[] }> {
  if (!rows.length) return { blocked: false, keptPrivateFacts: [] };
  const merges = await mergedEntities(tx, sourceId, rows.map(r => r.entity_slug).filter((s): s is string => !!s));
  const canonical = merges.size
    ? rows.map(r => (r.entity_slug && merges.has(r.entity_slug) ? { ...r, entity_slug: merges.get(r.entity_slug)! } : r))
    : [...rows];
  const resolved = await inheritRelinkedEntities(tx, sourceId, slug, canonical, { activeScope: { kind: 'all' } });
  const derivation = await conversationDerivation(tx, sourceId, slug);
  const cfg = await derivedGateConfig(tx);
  let blocked = false;
  const keptPrivateFacts: string[] = [];
  for (const row of resolved) {
    if (OUTCOME_SOURCES.has(row.source)) continue;
    const decision = decideFactWrite(row, {
      sourceId,
      slug,
      payload: conversationGatePayload(row),
      input: derivedGateInput(derivation.trust, requestId),
      cfg,
    });
    if (decision.action === 'hold' || decision.action === 'reject') {
      blocked = true;
      await applyGateDecision(tx, decision, { table: 'facts', sourceId }, async () => null);
    } else if (row.visibility === 'private') {
      keptPrivateFacts.push(row.fact);
    }
  }
  return { blocked, keptPrivateFacts };
}

export async function narrowStagedPrivateFacts(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  pageId: number,
  keptPrivateFacts: readonly string[],
  existingMatch?: { segmentSha256Hex: string; contextHashHex: string },
): Promise<void> {
  const narrowed = [...keptPrivateFacts];
  if (existingMatch && typeof tx.readSegmentDerivations === 'function') {
    const existing = await tx.readSegmentDerivations(pageId, { kind: WHOLE_PAGE_PROGRESS_KIND });
    for (const row of existing) {
      if (row.occurrenceId >= WHOLE_PAGE_OCCURRENCE_ID) continue;
      if (bytesToHex(row.segmentSha256) !== existingMatch.segmentSha256Hex || bytesToHex(row.contextHash) !== existingMatch.contextHashHex) continue;
      if (!isValidStagedSegmentOutput(row.output)) continue;
      for (const factRow of row.output.rows) {
        if (factRow.visibility === 'private' && !OUTCOME_SOURCES.has(factRow.source)) {
          narrowed.push(factRow.fact);
        }
      }
    }
  }
  if (narrowed.length) await tx.narrowConversationExpiredCopies(sourceId, slug, narrowed);
}

export class ConversationPageGoneError extends Error {}

/** Hold a page for the rest of the transaction and confirm it is still the one the run read (#11579). */
export async function holdConversationPage(tx: BrainEngine, sourceId: string, page: { id: number; slug: string }): Promise<void> {
  await tx.lockPageKeys([{ sourceId, slug: page.slug }]);
  if ((await tx.getPage(page.slug, { sourceId }))?.id !== page.id) throw new ConversationPageGoneError(`${page.slug} was deleted while its conversation was being read; nothing was stored`);
}

export async function publishConversationFacts(tx: BrainEngine, sourceId: string, slug: string, rows: UnnumberedFact[],
  opts: { scope: ConversationScope; requestId?: string; model?: string | null; segments?: ConversationSegmentsPublication; priorGateBlocked?: boolean }): Promise<{ deleted: number; facts_inserted: number; duplicates_skipped: number; purged_skipped: number; withdrawn_skipped?: number; gate_blocked?: boolean }> {
  // GST-5200: resolve carried free relinks/promotes ONCE under the page lock BEFORE write-gate and capture dedup,
  // scoped strictly to rows being retired so an append never copies an active relink from another window and the
  // exact entity resolved here is what gets inserted (no second contradictory pass inside insertConversationFacts).
  const segments = opts.segments;
  // #11579: sections are extracted long before they are published, so the page's privacy is read again here, under its lock.
  const current = await tx.getPage(slug, { sourceId });
  if (current && await tightenToStoredPage(tx, sourceId, 'world', current) === 'private') {
    rows = rows.map(r => (OUTCOME_SOURCES.has(r.source) ? r : { ...r, visibility: 'private' as const }));
  }
  const activeScope: RelinkCarryActiveScope = segments
    ? segments.relink_carry_all
      ? { kind: 'all' }
      : (() => {
        const moveSources = new Set(segments.moves.map(m => m.from));
        const replaceSet = new Set(segments.replace);
        const displaced = segments.moves.map(m => sourceWindowKey(m.to)).filter(k => !moveSources.has(k));
        const movedToReplaced = segments.moves.filter(m => replaceSet.has(sourceWindowKey(m.to))).map(m => m.from);
        const replace = [...new Set([...displaced, ...segments.replace.filter(k => !moveSources.has(k)), ...movedToReplaced])];
        let live: string[] | null = null;
        if (segments.live) {
          const liveSet = new Set(segments.live);
          const keptMoveSources = segments.moves
            .filter(m => liveSet.has(sourceWindowKey(m.to)) && !replaceSet.has(sourceWindowKey(m.to)))
            .map(m => m.from);
          live = [...new Set([...segments.live.filter(k => !moveSources.has(k)), ...keptMoveSources])];
        }
        return { kind: 'windows', replace, live };
      })()
    : opts.scope === 'full'
      ? { kind: 'all' }
      : { kind: 'none' };
  const merges = await mergedEntities(tx, sourceId, rows.map(r => r.entity_slug).filter((s): s is string => !!s));
  if (merges.size) {
    rows = rows.map(r => (r.entity_slug && merges.has(r.entity_slug) ? { ...r, entity_slug: merges.get(r.entity_slug)! } : r));
  }
  rows = await inheritRelinkedEntities(tx, sourceId, slug, rows, { activeScope });
  const derivation = await conversationDerivation(tx, sourceId, slug);
  // The model that read the conversation, so a run can be taken back by model; null on a queued entry that names none.
  const model = opts.model === undefined ? await getFactsExtractionModel(tx) : opts.model;
  const trust = model ? { ...derivation.trust, origin: { ...derivation.trust.origin!, model } } : derivation.trust;
  const cfg = await derivedGateConfig(tx);
  const gated = rows.map((row, index) => ({ row, index, decision: OUTCOME_SOURCES.has(row.source) ? null : decideFactWrite(row,
    { sourceId, slug, payload: conversationGatePayload(row), input: derivedGateInput(derivation.trust, opts.requestId), cfg }) }));
  for (const { decision } of gated) if (decision && decision.action !== 'insert') await applyGateDecision(tx, decision, { table: 'facts', sourceId }, async () => null);
  const kept = gated.filter(({ decision }) => decision?.action !== 'hold' && decision?.action !== 'reject');
  const gateBlocked = kept.length < rows.length;
  const effectiveGateBlocked = gateBlocked || opts.priorGateBlocked === true || segments?.prior_gate_blocked === true;
  const hasActive = (await countConversationFacts(tx, sourceId, slug)) > 0;
  const holdRetainsPriorSegments = !!segments && (segments.relink_carry_all === true || segments.dedup_same_page === true || opts.priorGateBlocked === true || segments.prior_gate_blocked === true);
  const blockSegmentRetire = holdRetainsPriorSegments && effectiveGateBlocked;
  const priorBlockedFull = !segments && opts.priorGateBlocked === true;
  // A forget or purge takes the source row FOR UPDATE: from here on none can commit between the checks below and the insert.
  await tx.lockSourceShared(sourceId);
  let retire = !segments && !priorBlockedFull && (!hasActive || (opts.scope === 'full' && !effectiveGateBlocked && kept.some(({ row }) => !OUTCOME_SOURCES.has(row.source))));
  const select = async () => {
    const replacingPage = retire || (!!segments && !segments.dedup_same_page && !blockSegmentRetire);
    // Only bypass same-page capture dedup when this publication is retiring prior rows of slug; gate-blocked and window-only batches deduplicate against retained rows.
    const scope = { engine: tx, sourceId, lane: CONVERSATION_FACTS_SOURCE_PREFIX, sessionId: null, anchor: null, ...(replacingPage ? { replacingPage: slug } : {}) };
    const published: typeof kept = [];
    const restated: Array<{ id: number; row: UnnumberedFact; index: number }> = [];
    const candidates = priorBlockedFull
      ? (hasActive ? kept.filter(({ row }) => OUTCOME_SOURCES.has(row.source)) : [])
      : (retire || opts.scope === 'window' || segments ? kept : kept.filter(({ row }) => OUTCOME_SOURCES.has(row.source)));
    const priors = await pipelined(tx, candidates.map(({ row }) => async () => row.dimension && row.value && row.entity_slug
      ? (await tx.executeRaw<{ value_hash: string }>(`SELECT value_hash FROM facts
        WHERE source_id=$1 AND entity_slug=$2 AND dimension=$3 AND value_hash IS NOT NULL AND expired_at IS NULL AND superseded_by IS NULL AND ${CONVERSATION_SLOT_SQL}
          AND COALESCE(valid_from, created_at) <= $4::timestamptz ORDER BY COALESCE(valid_from, created_at) DESC, id DESC LIMIT 1`,
        [sourceId, row.entity_slug, row.dimension, (row.valid_from ? new Date(row.valid_from) : new Date()).toISOString()]))[0]?.value_hash : undefined)) as Array<string | undefined>;
    const copies = await pipelined(tx, candidates.map(({ row }, i) => async () =>
      OUTCOME_SOURCES.has(row.source) || (priors[i] !== undefined && priors[i] !== valueHash(row.value!)) ? null
        : findCaptureDuplicate(scope, { fact: row.fact, entitySlug: row.entity_slug ?? null, visibility: row.visibility ?? 'private', attributedTo: row.attributed_to ?? null, reading: row }))) as Array<CaptureMatch | null>;
    for (const [i, entry] of candidates.entries()) {
      const copy = copies[i];
      if (copy) restated.push({ id: copy.id, row: entry.row, index: entry.index });
      else published.push(entry);
    }
    return { published, restated };
  };
  let { published, restated } = await select();
  let leftOut = { purged: 0, withdrawn: 0 };
  if (retire && hasActive) {
    const facts = published.flatMap(({ row }) => OUTCOME_SOURCES.has(row.source) ? [] : [row]);
    const blocked = await blockedConversationClaims(tx, sourceId, slug, facts);
    if (facts.every((_, i) => blocked.purged.has(i) || blocked.withdrawn.has(i) || blocked.superseded.has(i))) {
      retire = false;
      leftOut = { purged: blocked.purged.size, withdrawn: blocked.withdrawn.size };
      ({ published } = await select());
    }
  }
  const shared = await factsOthersState(tx, sourceId, slug);
  const leaving = retire ? 'all' : segments ? { moves: segments.moves, ...(blockSegmentRetire ? {} : { replace: segments.replace, live: segments.live }) } : 'none';
  const { deleted, ids, purged, unguarded, superseded } = await withWriteTrust(tx, trust, async () => {
    await passOnDropped(tx, sourceId, slug, shared, published.map(({ row }) => row), leaving);
    if (retire) return replaceConversationFacts(tx, sourceId, slug, published.map(({ row }) => row), { skipRelinkCarry: true });
    let retiredWindows = 0;
    if (segments) {
      if (segments.moves.length) retiredWindows += await moveSourceWindows(tx, sourceId, slug, segments.moves);
      if (segments.replace.length && !blockSegmentRetire) retiredWindows += await clearConversationFacts(tx, sourceId, slug, { keys: segments.replace, keep: false, unanchored: false });
      if (segments.live && !blockSegmentRetire) retiredWindows += await clearConversationFacts(tx, sourceId, slug, { keys: segments.live, keep: true, unanchored: true });
    }
    const outcomes = published.some(({ row }) => OUTCOME_SOURCES.has(row.source))
      ? await tx.deleteConversationOutcomeRows(sourceId, slug) : [];
    return { deleted: retiredWindows + outcomes.length, ...await insertConversationFacts(tx, sourceId, slug, published.map(({ row }) => row), { skipRelinkCarry: true }) };
  });
  const stored = published.filter((_, i) => !purged.has(i) && !unguarded.has(i) && !superseded.has(i));
  // #10443 + GST-5464: a claim this run narrows to private (stored, or skipped as a duplicate) narrows ALL copies
  // of it on this page (both expired history and any active world copy retained by a window/mixed-noise publication),
  // matched by claim fingerprint, so an unrelated heartbeat window can never leave a private claim publicly visible.
  const narrowed = kept.flatMap(({ row }) => row.visibility === 'private' && !OUTCOME_SOURCES.has(row.source) ? [row.fact] : []);
  if (narrowed.length) await tx.narrowConversationExpiredCopies(sourceId, slug, narrowed);
  if (segments) await stampSourceWindows(tx, ids, stored.map(({ index }) => segments.windows[index] ?? null));
  for (const [i, id] of ids.entries()) {
    await recordTaintEdges(tx, { table: 'facts', id, sourceId }, derivation.inputs);
    const decision = stored[i]?.decision;
    if (decision && ids.length === stored.length) await recordFlaggedRow(tx, decision, { table: 'facts', id, sourceId });
  }
  if (current) await forgetRestated(tx, sourceId, current.id, leaving);
  await carryRestatements(tx, sourceId, shared.flatMap(old => ids.filter((_, i) => stored[i] && saysThe(old, stored[i].row)).slice(0, 1).map(to => ({ from: old.id, to }))));
  for (const { id, row, index } of restated) {
    const window = segments?.windows[index];
    await recordRestatement(tx, id, derivation.inputs, sourceId, row, current && window ? { pageId: current.id, key: sourceWindowKey(window) } : null);
  }
  if (stored.some(({ row }) => row.source === TERMINAL_AUDIT_SOURCE)) await recordReextractMemo(tx, sourceId, slug); // #6764
  // Every committed publication starts the page's next generation, also one that changed no fact row.
  await bumpConversationPublicationSeq(tx, sourceId, slug);
  return { deleted, facts_inserted: stored.filter(({ row }) => !OUTCOME_SOURCES.has(row.source)).length, duplicates_skipped: restated.length, purged_skipped: purged.size + leftOut.purged, ...(unguarded.size + leftOut.withdrawn ? { withdrawn_skipped: unguarded.size + leftOut.withdrawn } : {}), ...(gateBlocked ? { gate_blocked: true } : {}) };
}

/**
 * The page's replacement under its lock: deletes the prior extractor rows
 * and inserts `rows` numbered above every remaining fact row of the page.
 * Callers publish through `publishConversationFacts`, which decides whether
 * the prior batch may be retired.
 */
export async function replaceConversationFacts(tx: BrainEngine, sourceId: string, slug: string,
  rows: UnnumberedFact[], opts?: { skipRelinkCarry?: boolean }): Promise<{ deleted: number; inserted: number; ids: number[] } & BlockedClaims> {
  const deleted = await clearConversationFacts(tx, sourceId, slug);
  return { deleted, ...await insertConversationFacts(tx, sourceId, slug, rows, opts) };
}

interface BlockedClaims { purged: Set<number>; withdrawn: Set<number>; unguarded: Set<number>; superseded: Set<number> }

/**
 * The indexes of the rows whose claim a page's extraction must not bring back, one set each.
 * #7438: the claim matches a purge tombstone (under the entity the row carries after relink inheritance; under any
 * subject for an unbacked name key, GBRA-574); the facts insert guard would otherwise refuse the whole statement.
 * `withdrawn`: the claim is withdrawn for the row's subject. Both match at any visibility, as for every automatic writer
 * (`isFactWithdrawn`), and a row whose subject the extraction could not name matches under any subject. `unguarded`:
 * withdrawn, but not at the row's own visibility and subject, so the insert guard would not store the row as expired.
 * #10895: the claim is already superseded on this page (matching occurrence valid_from across world <-> private
 * visibility replays; undo clears superseded_by).
 * #7778: never the page outcome row, which no tombstone applies to (the guard exempts it too).
 */
async function blockedConversationClaims(tx: BrainEngine, sourceId: string, slug: string, rows: readonly UnnumberedFact[]): Promise<BlockedClaims> {
  if (!rows.length) return { purged: new Set(), withdrawn: new Set(), unguarded: new Set(), superseded: new Set() };
  const rowFacts = rows.map(row => ensureWellFormed(row.fact));
  const rowVis = rows.map(row => row.visibility ?? 'private');
  const rowEntities = rows.map(row => row.entity_slug ? ensureWellFormed(row.entity_slug) : null);
  const rowSources = rows.map(row => row.source ?? null);
  const rowValidFrom = rows.map(row => row.valid_from ? new Date(row.valid_from).toISOString() : null);
  const anySubject = `(n.entity_slug IS NULL OR ${unbackedEntitySql('n', '$1')})`;
  // #12768: a withdrawal on a member page stays on it. A claim this page itself filed there stays withdrawn when the page's speakers are corrected and the claim loses that subject.
  const refiled = `(${anySubject} AND EXISTS (SELECT 1 FROM facts f WHERE f.source_id=$1 AND f.source_markdown_slug=$5 AND f.entity_slug=w.subject
        AND f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND gbrain_fact_fingerprint(f.fact)=gbrain_fact_fingerprint(n.fact)))`;
  const withdrawals = (visibility: string, unbacked: string, or = 'false') => `SELECT 1 FROM fact_withdrawals w WHERE w.source_id=$1 AND ${visibility}
        AND (${withdrawalCoversRowSql('w', 'n', unbacked)} OR ${or}) AND w.fact_hash IN (gbrain_fact_fingerprint(n.fact), gbrain_fact_fingerprint_v1(n.fact))`;
  const blocked = await tx.executeRaw<{ ord: number | string; is_purged: boolean; is_withdrawn: boolean; is_guarded: boolean; superseded_facts: string[] | null }>(`SELECT n.ord,
      EXISTS (SELECT 1 FROM fact_purges p WHERE p.source_id=$1
        AND (p.subject IN ('*', n.entity_slug) OR ${anySubject}) AND p.fact_hash=gbrain_fact_fingerprint(n.fact)) AS is_purged,
      EXISTS (${withdrawals("w.visibility IN ('private', 'world')", anySubject, refiled)}) AS is_withdrawn,
      EXISTS (${withdrawals('w.visibility=n.visibility', unbackedEntitySql('n', '$1'))}) AS is_guarded,
      ARRAY(SELECT f.fact FROM facts f
        WHERE f.source_id=$1 AND f.source_markdown_slug=$5
          AND f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND f.superseded_by IS NOT NULL
          AND f.entity_slug IS NOT DISTINCT FROM n.entity_slug
          AND f.valid_from IS NOT DISTINCT FROM n.valid_from
          AND gbrain_fact_fingerprint(f.fact)=gbrain_fact_fingerprint(n.fact)) AS superseded_facts
    FROM (SELECT r.*, $5::text AS source_markdown_slug FROM unnest($2::text[], $3::text[], $4::text[], $6::timestamptz[], $7::text[]) WITH ORDINALITY AS r(fact, entity_slug, source, valid_from, visibility, ord)) n
    WHERE NOT ${outcomeMarkerSql('n')}`,
  [sourceId, rowFacts, rowEntities, rowSources, slug, rowValidFrom, rowVis]);
  const purged = new Set<number>();
  const withdrawn = new Set<number>();
  const unguarded = new Set<number>();
  const superseded = new Set<number>();
  for (const match of blocked) {
    const idx = Number(match.ord) - 1;
    const pFlag = match.is_purged === true || (match.is_purged as unknown) === 't';
    const sFlag = (match.superseded_facts ?? []).some(fact => claimMarks(fact) === claimMarks(rowFacts[idx]!));
    if (pFlag) purged.add(idx);
    else if (sFlag) superseded.add(idx);
    else if (match.is_withdrawn === true || (match.is_withdrawn as unknown) === 't') {
      withdrawn.add(idx);
      if (match.is_guarded !== true && (match.is_guarded as unknown) !== 't') unguarded.add(idx);
    }
  }
  return { purged, withdrawn, unguarded, superseded };
}

/**
 * Inserts `rows` numbered above every fact row of the page; a lost insert throws, rolling the publication back.
 * The rows `blockedConversationClaims` names are left out and their indexes returned, but one the
 * insert guard stores as expired.
 */
async function insertConversationFacts(tx: BrainEngine, sourceId: string, slug: string, rows: UnnumberedFact[], opts?: { skipRelinkCarry?: boolean }): Promise<{ inserted: number; ids: number[] } & BlockedClaims> {
  if (rows.length && !opts?.skipRelinkCarry) rows = await inheritRelinkedEntities(tx, sourceId, slug, rows);
  const blocked = await blockedConversationClaims(tx, sourceId, slug, rows);
  rows = await insertableSlots(tx, sourceId, slug, rows.filter((_, i) => !blocked.purged.has(i) && !blocked.unguarded.has(i) && !blocked.superseded.has(i)));
  if (!rows.length) return { inserted: 0, ids: [], ...blocked };
  const [top] = await tx.executeRaw<{ n: number | string | null }>(
    'SELECT max(row_num) AS n FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [sourceId, slug]);
  const start = top?.n == null ? 0 : Number(top.n) + 1;
  const { inserted, ids } = await tx.insertFacts(rows.map((fact, i) => ({ ...fact, row_num: start + i, source_markdown_slug: slug })), { source_id: sourceId }); // gbrain-allow-direct-insert: a conversation page's derived fact batch replaced under its page lock (inside the receipted publication on a managed brain)
  if (inserted !== rows.length) {
    throw opError('storage_error', 'A conversation fact insert was lost; the page\'s prior facts were kept.',
      `Only ${inserted} of ${rows.length} fact rows of ${slug} in source ${sourceId} were inserted, so the replacement rolled back. Run the extraction for the page again; report this if it repeats.`);
  }
  const subjects = rows.filter(row => row.entity_slug && !row.expired_at && (!row.valid_until || row.valid_until > new Date()) &&
    !(AUDIT_ROW_SOURCES as readonly string[]).includes(row.source)).map(row => row.entity_slug);
  if (subjects.length) {
    const identity = await sourceIdentity(tx, sourceId);
    const owner = ownerOf(identity, sourceId);
    if (!identity.degraded && subjects.includes(owner.entity)) await recordOwnerEntityChoice(tx, sourceId, identity, owner.entity);
  }
  return { inserted, ids, ...blocked };
}

/**
 * GBRA-574 B2: the rows' slots as the facts unique slot index (source, entity, dimension, value_hash, page, valid_from)
 * admits them, so it never fails the insert. A slot outside the vocabulary or on a row without an entity (after subject
 * inference, merges and relink inheritance) is dropped, and so is a slot whose key a row of the page already holds or an
 * earlier row of the batch takes; the fact itself is always kept.
 */
async function insertableSlots(tx: BrainEngine, sourceId: string, slug: string, rows: UnnumberedFact[]): Promise<UnnumberedFact[]> {
  if (!rows.some(row => row.dimension)) return rows;
  const key = (entity: string, dimension: string, hash: string, validFrom: Date | string | null | undefined) =>
    [entity, dimension, hash, validFrom == null ? 'now' : new Date(validFrom).getTime()].join('\u0000');
  const held = await tx.executeRaw<{ entity_slug: string; dimension: string; value_hash: string; valid_from: Date | string }>(
    'SELECT entity_slug, dimension, value_hash, valid_from FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND dimension IS NOT NULL', [sourceId, slug]);
  const taken = new Set(held.map(h => key(h.entity_slug, h.dimension, h.value_hash, h.valid_from)));
  return rows.map(({ dimension, value, ...row }) => {
    const slot = normalizeSlot(dimension, value, row.entity_slug);
    if (!slot) return row;
    const k = key(row.entity_slug!, slot.dimension, valueHash(slot.value), row.valid_from);
    if (taken.has(k)) return row;
    taken.add(k);
    return { ...row, ...slot };
  });
}

/** Context marker `gbrain repair conversation-labels` appends to the rows it retires. */
export const LABEL_RETIRED_MARKER = 'retired: conversation-labels';

/**
/** The page's active conversation facts, audit rows aside: what a clear would lose that a window extraction may not see again. */
export async function countConversationFacts(db: BrainEngine, sourceId: string, slug: string): Promise<number> {
  const [row] = await db.executeRaw<{ count: string }>(`SELECT count(*)::text AS count FROM facts f WHERE f.source_id=$1 AND f.source_markdown_slug=$2
    AND f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND f.expired_at IS NULL AND NOT (f.source = ANY($3::text[]))`, [sourceId, slug, [...AUDIT_ROW_SOURCES]]);
  return Number(row?.count ?? 0);
}

/** The page's active conversation facts anchored to window `key`. */
export async function countWindowFacts(db: BrainEngine, sourceId: string, slug: string, key: string): Promise<number> {
  const [row] = await db.executeRaw<{ count: string }>(`SELECT count(*)::text AS count FROM facts f WHERE f.source_id=$1 AND f.source_markdown_slug=$2
    AND f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND f.expired_at IS NULL AND f.source_window IS NOT NULL AND ${WINDOW_KEY_SQL} = $3`, [sourceId, slug, key]);
  return Number(row?.count ?? 0);
}

/** The page's active conversation facts a settled collection keeping window `keys` removes: anchored to another window, or unanchored. */
export async function countConversationFactsOutside(db: BrainEngine, sourceId: string, slug: string, keys: readonly string[]): Promise<number> {
  const [row] = await db.executeRaw<{ count: string }>(`SELECT count(*)::text AS count FROM facts f WHERE f.source_id=$1 AND f.source_markdown_slug=$2
    AND f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND NOT (f.source = ANY($3::text[])) AND f.expired_at IS NULL
    AND (f.source_window IS NULL OR NOT (${WINDOW_KEY_SQL} = ANY($4::text[])))`, [sourceId, slug, [...AUDIT_ROW_SOURCES], [...keys]]);
  return Number(row?.count ?? 0);
}

/**
 * Clears a page's prior extractor batch before a replacement without losing history (#10443): every active
 * extractor fact is expired and keeps its row, so active reads drop it while `recall --include-expired` and the
 * open loops and `superseded_by` links that reference it keep it. A row `gbrain facts relink --conversation`
 * linked is expired the same way, so the replacement inherits its entity (conversation-relink-carry.ts). Only the
 * page's audit checkpoint rows are deleted. Returns the rows removed from the active batch.
 * With `windows`, only the page's anchored facts whose window key is in `keys` (`keep` false) or not in it (`keep` true),
 * and its unanchored facts when `unanchored`.
 */
export async function clearConversationFacts(db: BrainEngine, sourceId: string, slug: string,
  windows?: { keys: readonly string[]; keep: boolean; unanchored: boolean }): Promise<number> {
  return db.clearConversationPageFacts(sourceId, slug, windows);
}


type VersionTokenOf = (db: BrainEngine, page: Page) => Promise<string>;

/**
 * Under the lock, one member on its own: skipped when its page was deleted,
 * replaced or moved; blocked (a durable not-extractable outcome naming the
 * reason, prior facts kept) when its rows cannot be published; replaced
 * otherwise. Never throws for one member's state.
 */
async function applyEntry(tx: BrainEngine, row: WriteRequest, entry: ConversationPageEntry, signature: FactEmbeddingSignature | null,
  versionTokenOf: VersionTokenOf): Promise<ConversationPageResult & { vectors_dropped: number }> {
  const base = { slug: entry.slug, generation: entry.generation, deleted: 0, facts_inserted: 0, page_outcome: null, newest_end: null, vectors_dropped: 0 };
  const page = await tx.getPage(entry.slug, { sourceId: row.source_id });
  if (!page || page.id !== Number(entry.page_id)) return { ...base, status: 'skipped', reason: 'page_identity_changed' };
  const token = await versionTokenOf(tx, page);
  if (page.knowledge_revision !== entry.expected_revision || token !== entry.version_token) return { ...base, status: 'skipped', reason: 'revision_conflict' };
  const validSelectors = Number.isSafeInteger(entry.extractor_version)
    && typeof entry.selectors === 'object' && entry.selectors !== null && !Array.isArray(entry.selectors)
    && (entry.selectors.since === null || typeof entry.selectors.since === 'string')
    && Number.isSafeInteger(entry.selectors.segment_limit);
  const problem = validSelectors ? entryProblem(entry) : 'it carries an invalid extractor version or selectors';
  if (!problem || (validSelectors && typeof entry.generation === 'string' && /^[0-9a-f]{64}$/.test(entry.generation))) {
    const currentGeneration = conversationGenerationKey({
      sourceIncarnation: row.source_incarnation ?? row.authority.sourceIncarnation, pageId: page.id, revision: page.knowledge_revision,
      versionToken: token, extractorVersion: entry.extractor_version, since: entry.selectors.since,
      segmentLimit: entry.selectors.segment_limit, baseFactId: await readNewestConversationFactId(tx, row.source_id, entry.slug),
      publicationSeq: await readConversationPublicationSeq(tx, page.id),
    });
    if (currentGeneration !== entry.generation) return { ...base, status: 'skipped', reason: 'revision_conflict' };
  } else if (Object.hasOwn(entry, 'publication_seq') && entry.publication_seq !== await readConversationPublicationSeq(tx, page.id)) {
    // The key cannot be recomputed from malformed selectors, but a later publication of the page committed: stale, not blocked.
    return { ...base, status: 'skipped', reason: 'revision_conflict' };
  }
  if (problem) {
    const top = await tx.maxConversationRowNum(row.source_id, entry.slug);
    const blocked: ConversationFactRow = { fact: 'EXTRACTION_NOT_APPLICABLE', kind: 'fact', entity_slug: null, source: NON_EXTRACTABLE_AUDIT_SOURCE,
      source_session: `${NON_EXTRACTABLE_AUDIT_SOURCE}:${entry.slug}:${token}`, confidence: 1.0, notability: 'low',
      context: stampExtractorVersion(`scanned, not extractable: blocked: ${problem} (request ${row.request_id})`),
      row_num: top == null ? 0 : Number(top) + 1, source_markdown_slug: entry.slug };
    const { inserted } = await tx.insertFacts([blocked], { source_id: row.source_id }); // gbrain-allow-direct-insert: the durable blocked outcome of a conversation page whose frozen rows failed validation, inside its receipted batch publication
    if (inserted !== 1) throw opError('storage_error', 'A blocked conversation outcome was not written; the batch rolled back.',
      `Request ${row.request_id} could not record that ${entry.slug} in source ${row.source_id} is blocked, so none of its pages changed. Run the extraction again; report this if it repeats.`,
      { fix: receiptFix(row.request_id) });
    await clearWholePageProgress(tx, page.id);
    await bumpConversationPublicationSeq(tx, row.source_id, entry.slug);
    return { ...base, status: 'blocked', reason: problem, page_outcome: 'non_extractable' };
  }
  const vectors = !!signature && !!entry.embedding && signature.model === entry.embedding.model && signature.dimensions === entry.embedding.dimensions;
  const rows = entry.rows.map(fact => ({
    ...fact, visibility: OUTCOME_SOURCES.has(fact.source) || fact.visibility === 'private' ? 'private' as const : entry.visibility, entity_slug: fact.entity_slug ?? null,
    valid_from: fact.valid_from == null ? null : new Date(fact.valid_from), valid_until: fact.valid_until ? new Date(fact.valid_until) : null,
    embedding: vectors && fact.embedding ? new Float32Array(fact.embedding) : null,
    embedding_model: vectors && fact.embedding ? entry.embedding!.model : null,
  }));
  // Entries frozen before #7013 carry no scope: a --since run counts as a window, an entry without its outcome as partial.
  const scope = entry.scope ?? (!entry.complete ? 'partial' : entry.selectors?.since ? 'window' : 'full');
  const { deleted, facts_inserted, purged_skipped, withdrawn_skipped, gate_blocked } = await publishConversationFacts(tx, row.source_id, entry.slug, rows, {
    scope,
    requestId: row.id,
    model: typeof entry.model === 'string' ? entry.model : null,
    ...(entry.segments ? { segments: entry.segments } : {}),
    ...(entry.progress?.prior_gate_blocked ? { priorGateBlocked: true } : {}),
  });
  let progressPersisted = false;
  let stagedPurged = 0;
  if (entry.progress?.action === 'upsert') {
    const upserted = await applyManagedProgressUpsert(tx, row.source_id, row.id, page.id, entry.slug, entry.visibility, entry.progress, gate_blocked === true);
    progressPersisted = upserted.persisted;
    stagedPurged = upserted.purged;
  } else if (entry.progress?.action === 'clear' || entry.complete) {
    await clearWholePageProgress(tx, page.id);
  }
  const totalPurged = purged_skipped + stagedPurged;
  const outcome = entry.rows.find(fact => OUTCOME_SOURCES.has(fact.source));
  return { ...base, status: 'committed', deleted, facts_inserted, ...(totalPurged ? { facts_skipped_purged: totalPurged } : {}), ...(withdrawn_skipped ? { facts_skipped_withdrawn: withdrawn_skipped } : {}),
    ...(progressPersisted ? { partial_progress: true } : {}),
    ...(entry.progress?.action === 'upsert' && !progressPersisted && !entry.complete ? { progress_unsaved: true } : {}),
    ...(entry.progress?.action === 'clear' && !entry.complete ? { progress_cleared: true } : {}),
    page_outcome: outcome ? (outcome.source === TERMINAL_AUDIT_SOURCE ? 'complete' : 'non_extractable') : null, newest_end: entry.newest_end,
    vectors_dropped: vectors ? 0 : entry.rows.filter(fact => fact.embedding).length };
}

/** Persist a managed whole-page progress upsert (plus off-table staged replacement segments when `staged: true`). */
async function applyManagedProgressUpsert(
  tx: BrainEngine,
  sourceId: string,
  requestId: string,
  pageId: number,
  slug: string,
  entryVisibility: 'private' | 'world',
  progress: ManagedWholePageProgress,
  liveGateBlocked: boolean,
): Promise<{ persisted: boolean; purged: number }> {
  const segSha = hexToBytes(progress.segment_sha256_hex!);
  const ctxHash = hexToBytes(progress.context_hash_hex!);
  const baseOut = progress.output!;
  if (baseOut.staged === true) {
    const stagedList = progress.staged_segments ?? [];
    const tightened = stagedList.map((s) => ({
      ordinal: s.ordinal,
      sha: s.sha,
      rows: s.rows.map((r) => ({ ...r, visibility: r.visibility === 'private' ? 'private' as const : entryVisibility })),
    }));
    const filtered = await filterPurgedStagedSegments(tx, sourceId, slug, tightened, entryVisibility);
    const adjustedOut = filtered.purged > 0
      ? { ...baseOut, completed: baseOut.completed.map((c) => (filtered.countByOrdinal.has(c.ordinal) ? { ...c, facts: filtered.countByOrdinal.get(c.ordinal)! } : c)) }
      : baseOut;
    const hydrated = filtered.segments.flatMap((s) => s.rows.map((r, i) => hydrateStagedFactRow(r, slug, i, entryVisibility)));
    const gate = await checkStagedWriteGate(tx, sourceId, slug, hydrated, requestId);
    const stagedBlocked = adjustedOut.gate_blocked === true || liveGateBlocked || gate.blocked;
    if (stagedBlocked) {
      await narrowStagedPrivateFacts(
        tx,
        sourceId,
        slug,
        pageId,
        gate.keptPrivateFacts,
        adjustedOut.gate_blocked !== true && !progress.clear_existing_staged
          ? { segmentSha256Hex: progress.segment_sha256_hex!, contextHashHex: progress.context_hash_hex! }
          : undefined,
      );
      await clearWholePageProgress(tx, pageId);
      const { staged: _drop, ...rest } = adjustedOut;
      const persisted = await upsertWholePageDerivationsSafe(tx, pageId, [wholePageProgressDerivationInput(pageId, segSha, ctxHash, { ...rest, gate_blocked: true })]);
      return { persisted, purged: filtered.purged };
    }
    if (progress.clear_existing_staged) await clearWholePageProgress(tx, pageId);
    const persisted = await upsertWholePageDerivationsSafe(tx, pageId, [
      wholePageProgressDerivationInput(pageId, segSha, ctxHash, adjustedOut),
      ...filtered.segments.map((s) => wholePageStagedDerivationInput(pageId, segSha, ctxHash, s)),
    ]);
    return { persisted, purged: filtered.purged };
  }
  if (progress.clear_existing_staged) await clearWholePageProgress(tx, pageId);
  const out = liveGateBlocked ? { ...baseOut, gate_blocked: true } : baseOut;
  const persisted = await upsertWholePageDerivationsSafe(tx, pageId, [wholePageProgressDerivationInput(pageId, segSha, ctxHash, out)]);
  return { persisted, purged: 0 };
}

/** Preparer for `managed_maintenance_conversation_facts`: a database-only batch publication holding every member's page key. */
export async function prepareConversationFactsPublication(engine: BrainEngine, row: WriteRequest, config: GBrainConfig): Promise<PreparedMutation> {
  const p = validateIntent(row);
  const { currentConversationVersionToken } = await import('../../commands/extract-conversation-facts.ts');
  const authorize = async (db: BrainEngine) => {
    await authorizeWrite(db, row.authority, 'submit_job', row.slug);
    for (const entry of p.pages) await authorizeWrite(db, row.authority, 'submit_job', entry.slug);
  };
  await authorize(engine);
  return { observedRevision: null, noop: true, additionalPageKeys: p.pages.map(entry => ({ sourceId: row.source_id, slug: entry.slug })),
    validate: authorize,
    apply: async tx => {
      const signature = p.pages.some(entry => entry.rows?.some(fact => fact.embedding)) ? await resolveManagedFactsEmbedding(tx, config, true) : null;
      const pages: ConversationPageResult[] = [];
      let dropped = 0;
      for (const entry of p.pages) {
        const { vectors_dropped, ...result } = await applyEntry(tx, row, entry, signature, currentConversationVersionToken);
        dropped += vectors_dropped;
        pages.push(result);
      }
      const count = (status: ConversationPageResult['status']) => pages.filter(page => page.status === status).length;
      return { status: 'completed', pages, committed: count('committed'), skipped: count('skipped'), blocked: count('blocked'),
        facts_inserted: pages.reduce((n, page) => n + page.facts_inserted, 0), ...(dropped ? { vectors_dropped: dropped } : {}) };
    } };
}

/** A managed extraction run's publication context; null on an unmanaged brain or a dry run. */
export interface ManagedConversationPublisher {
  retryReceipts: WeakMap<ConversationPageEntry, RetryReceipt>;
  engine: BrainEngine;
  config: GBrainConfig;
  /** Resolves the run's publication context once, for the first page with managed work (`readyPublisher`). */
  prepare: () => Promise<ManagedPublisherRun>;
  run: Promise<ManagedPublisherRun> | null;
  /** Unsettled batches this run already waited for, by request row id. */
  settled: Map<string, WriteRequest>;
  /** The batch being filled, and its entries' intent bytes. */
  batch: ConversationPageEntry[];
  bytes: number;
}

interface ManagedPublisherRun {
  authority: MaintenanceAuthority;
  checkHeadroom: () => Promise<void>;
  /** The facts embedding signature frozen entries carry (null: no vectors). */
  embedding: FactEmbeddingSignature | null;
  /** The writer's unsettled and failed batches by member generation, read once per run. */
  index: Map<string, GenerationHistory>;
}

/** Errors from resolving a run's publication context: they stop the run, not one page. */
const RUN_STOPPING = new WeakSet<object>();

/** The run counters a managed batch publication books into. */
export interface ManagedRunCounters {
  pages_processed: number; pages_marked_non_extractable: number; pages_skipped_too_large: number; pages_failed: number;
  orphan_facts_cleaned: number; facts_inserted: number; facts_skipped_purged?: number; facts_skipped_withdrawn?: number; pages_pending?: number; pages_blocked?: number;
  /** Pages the run listed more than once and extracted once (#6500). */
  pages_skipped_duplicate_listing?: number;
  /** Pages with durable mid-page segment progress saved (#12034). */
  pages_partial?: number;
  /** Pages cut mid-page by a budget or abort cap (#12034). */
  budget_cut_pages?: BudgetCutPage[];
}

interface ManagedRunState {
  gate?: RetryGate;
  managed: ManagedConversationPublisher | null;
  sourceId: string;
  segmentLimit: number;
  factVisibility: 'private' | 'world';
  result: ManagedRunCounters;
  /** The run's per-page checkpoint ends, keyed `${sourceId}|${slug}`. */
  cpMap: Map<string, string>;
}

interface PageSnapshot { page: Page; versionToken: string }
export interface ManagedPageStart { generation: Generation; attempt: number; since: string | null }

const log = (line: string) => process.stderr.write(`[extract-conversation-facts] ${line}\n`);

/**
 * On a managed brain, refuses a caller the coordinator cannot accept (a
 * remote job or writer) and an inactive source before any provider work,
 * dry runs included; then (not for a dry run, which writes and registers
 * nothing) returns the run's publisher. Once per run, at the first page with managed work and
 * before its model call, it preflights the maintenance authority, resolves
 * the facts embedding signature, checks that the planned batch requests fit
 * the writer's request capacity, and reads its unsettled and failed batches;
 * a failure there stops the run. A run with nothing to publish preflights
 * nothing, so a source whose owner is on another host is not reported failed.
 */
interface AdmissionOptions {
  dryRun?: boolean; slugs?: string[]; slug?: string; limit?: number; force?: boolean; types?: readonly AllowedType[];
  deadlineAtMs?: number; noEmbed?: boolean; excludeCron?: boolean; allowedCronJobs?: readonly string[];
  retryPaused?: boolean; isPaused?: (slug: string) => Promise<boolean>;
}

export async function managedConversationPublisher(engine: BrainEngine, sourceId: string,
  opts: AdmissionOptions): Promise<ManagedConversationPublisher | null> {
  if (!await maintenanceCallerPreflight(engine, sourceId) || opts.dryRun) return null;
  const config = loadConfig() ?? { engine: engine.kind };
  const prepare = async (): Promise<ManagedPublisherRun> => {
    const authority = (await maintenancePreflight(engine, sourceId, undefined, { deadlineAtMs: opts.deadlineAtMs }))!;
    const index = await loadGenerationIndex(engine, authority);
    let first: Promise<void> | undefined;
    const checkHeadroom = () => first ??= plannedAdmissions(engine, sourceId, opts)
      .then(n => assertConversationAdmissionHeadroom(engine, authority, n))
      .catch(error => {
        if (error instanceof Error) RUN_STOPPING.add(error);
        throw error;
      });
    return { authority, checkHeadroom, embedding: opts.noEmbed ? null : await resolveManagedFactsEmbedding(engine, config), index };
  };
  return { engine, config, prepare, run: null, settled: new Map(), retryReceipts: new WeakMap(), batch: [], bytes: 0 };
}

/** The run's publication context, resolved by its first page with managed work, so a run with nothing to publish never preflights. */
function readyPublisher(m: ManagedConversationPublisher): Promise<ManagedPublisherRun> {
  return m.run ??= m.prepare().catch((error: unknown) => {
    if (error && typeof error === 'object') RUN_STOPPING.add(error);
    throw error;
  });
}

async function settledRequest(m: ManagedConversationPublisher, r: ManagedPublisherRun, id: string): Promise<WriteRequest | null> {
  const cached = m.settled.get(id);
  if (cached) return cached;
  const prior = await getWriteRequestById(m.engine, id);
  if (!prior) return null;
  await authorizeStoredRequest(m.engine, prior);
  const wait = r.authority.wait!;
  const row = wait.observe(await waitForWrite(m.engine, prior, m.config, wait.ms()));
  m.settled.set(id, row);
  return row;
}

/**
 * Before any model work for one page: resolve its generation and settle it
 * without the model when this writer already admitted it in a batch
 * (replayed, resubmitted, pending or blocked), or when its largest possible
 * entry cannot fit one request. Returns the generation to extract into
 * otherwise.
 */
export async function managedPendingId(m: ManagedConversationPublisher, gate: RetryGate): Promise<string | undefined> {
  if (isRetry(gate.observed) && gate.observed.version_token === gate.version && gate.observed.pending_request_id) return gate.observed.pending_request_id;
  const r = await readyPublisher(m);
  if (!r.index.size) return;
  const generation = await conversationGeneration(m.engine, r.authority, {
    slug: gate.page.slug, page: gate.page, versionToken: gate.version, since: null, segmentLimit: 0,
  });
  return r.index.get(generation.key)?.pending?.id;
}

async function reconcileRetry(engine: BrainEngine, entry: ConversationPageEntry, current: RetryReceipt | null | undefined,
  status: ConversationPageResult['status'] | 'pending' | 'failed', id?: string) {
  if (!current || current.version_token !== entry.version_token) return;
  if (!entry.complete || entry.selectors.since !== null || entry.selectors.segment_limit !== 0) return;
  try {
    const next = status === 'committed' || status === 'blocked' ? current.preserved_tail_receipt ?? null
      : { ...current, pending_request_id: id, revision: current.revision + 1 };
    await setExtractionReceiptChecked(engine, entry.page_id, 'conversation_facts', next, current);
  } catch {
    log(`${entry.slug}: could not reconcile retry status after ${status}; check gbrain doctor --json`);
  }
}

export async function confirmManagedRetry(state: ManagedRunState, gate: RetryGate): Promise<boolean> {
  const m = state.managed!;
  const id = await managedPendingId(m, gate);
  if (!id) return false;
  const r = await readyPublisher(m);
  const row = await settledRequest(m, r, id);
  if (row && !isTerminal(row)) {
    state.result.pages_pending = (state.result.pages_pending ?? 0) + 1;
    log(`${gate.page.slug}: its batch request ${row.request_id} is still pending; rerun to confirm (no model call)`);
    return true;
  }
  const entry = (row?.intent as ConversationFactsIntent | null)?.pages?.find(p => p.page_id === gate.page.id && p.version_token === gate.version);
  if (!entry && isRetry(gate.observed) && gate.observed.pending_request_id === id) {
    // The request finished without this page's outcome and was compacted, so nothing is left to confirm.
    const settled: RetryReceipt = { ...gate.observed, pending_request_id: undefined, revision: gate.observed.revision + 1 };
    if (!await setExtractionReceiptChecked(m.engine, gate.page.id, 'conversation_facts', settled, gate.observed)) throw new Error('Extraction receipt changed');
    if (gate.prior) gate.prior = settled;
    gate.observed = settled;
    return false;
  }
  const result = (row?.outcome?.pages as ConversationPageResult[] | undefined)?.find(p => p.generation === entry?.generation);
  if (entry && isRetry(gate.observed)) await reconcileRetry(m.engine, entry, gate.observed, result?.status ?? 'failed');
  if (result) bookPage(state, result);
  else state.result.pages_failed++;
  return true;
}

export async function startManagedPage(state: ManagedRunState, snapshot: PageSnapshot, sinceIso: string | undefined, segments: number,
  opts?: { clampToSegmentLimit?: boolean },
): Promise<{ done: { newEndIso: null } } | { start: ManagedPageStart }> {
  const m = state.managed!;
  const r = await readyPublisher(m);
  const { page } = snapshot;
  const done = { done: { newEndIso: null } } as const;
  const generation = await conversationGeneration(m.engine, r.authority, {
    slug: page.slug, page, versionToken: snapshot.versionToken, since: sinceIso ?? null, segmentLimit: state.segmentLimit,
  });
  const history = r.index.get(generation.key) ?? { pending: null, failed: [] };
  if (history.pending) {
    const row = (await settledRequest(m, r, history.pending.id))!;
    if (!isTerminal(row)) {
      state.result.pages_pending = (state.result.pages_pending ?? 0) + 1;
      log(`${page.slug}: its batch request ${row.request_id} is accepted and still pending; rerun to confirm (no model call)`);
      return done;
    }
    const result = row.state === 'committed' ? ((row.outcome?.pages ?? []) as ConversationPageResult[]).find(r => r.generation === generation.key) : undefined;
    if (result) {
      log(`${page.slug}: replaying its committed batch request ${row.request_id}; no model call`);
      bookPage(state, result);
      const entry = (row.intent as ConversationFactsIntent | null)?.pages?.find(p => p.generation === generation.key);
      if (entry) await reconcileRetry(m.engine, entry, state.gate?.prior, result.status);
      return done;
    }
    if (row.state !== 'committed') history.failed.push({ id: row.id, requestId: row.request_id, code: row.error_code ?? row.state, attempt: history.pending.attempt,
      alone: new Set(((row.intent as ConversationFactsIntent | null)?.pages ?? []).map(entry => entry.generation)).size === 1 });
    history.pending = null;
  }
  const deterministic = history.failed.find(f => f.alone && DETERMINISTIC_CODES.has(f.code));
  if (deterministic || history.failed.length >= MAX_GENERATION_ATTEMPTS) {
    const last = deterministic ?? history.failed.at(-1)!;
    state.result.pages_blocked = (state.result.pages_blocked ?? 0) + 1;
    log(`SKIP ${page.slug}: ${deterministic ? `its batch request ${last.requestId} failed (${last.code})` : `${MAX_GENERATION_ATTEMPTS} batch requests holding it failed`} at this page version, so no model call runs again until the page changes. Read the receipt: gbrain write-request -- ${last.requestId}`);
    return done;
  }
  const attempt = history.failed.length ? Math.max(...history.failed.map(f => f.attempt)) + 1 : 0;
  const last = history.failed.at(-1);
  const stored = last && !REEXTRACT_CODES.has(last.code) ? await storedEntry(m.engine, last.id, generation.key) : null;
  await r.checkHeadroom();
  if (!m.batch.length) await assertConversationAdmissionHeadroom(m.engine, r.authority);
  if (stored) {
    log(`${page.slug}: resubmitting its stored entry from failed batch request ${last!.requestId} (attempt ${attempt + 1}); no model call`);
    await enqueueEntry(state, { ...stored, attempt });
    return done;
  }
  const planned = opts?.clampToSegmentLimit === false || state.segmentLimit === 0 ? segments : Math.min(segments, state.segmentLimit);
  const estimate = estimateConversationIntentBytes(planned, r.embedding);
  const limit = await conversationIntentByteLimit(m.engine);
  if (estimate > limit) {
    state.result.pages_skipped_too_large++;
    log(`SKIP ${page.slug}: up to ${planned} segment(s) could freeze a ${estimate}-byte batch, over the ${limit}-byte request limit; its prior facts were kept and no model call ran. Narrow it with --slug ${page.slug} --segment-limit <n>`);
    return done;
  }
  return { start: { generation, attempt, since: sinceIso ?? null } };
}

/** Freezes one extracted page into the run's batch; the batch publishes once a cap is reached (and at the end of the run). */
export async function enqueueManagedPage(state: ManagedRunState, snapshot: PageSnapshot, start: ManagedPageStart,
  rows: ConversationFactRow[], newestEnd: string | null, scope: ConversationScope,
  extra?: { segments?: ConversationSegmentsPublication; progress?: ManagedWholePageProgress }): Promise<void> {
  const m = state.managed!;
  await enqueueEntry(state, await buildConversationPage(m.engine, m.config, { slug: snapshot.page.slug, generation: start.generation, attempt: start.attempt,
    versionToken: snapshot.versionToken, since: start.since, segmentLimit: state.segmentLimit, scope }, rows, { newestEnd, visibility: await tightenToStoredPage(m.engine, state.sourceId, state.factVisibility, snapshot.page), ...(extra?.segments ? { segments: extra.segments } : {}), ...(extra?.progress ? { progress: extra.progress } : {}) }));
}

async function enqueueEntry(state: ManagedRunState, entry: ConversationPageEntry): Promise<void> {
  const m = state.managed!;
  if (state.gate?.prior) m.retryReceipts.set(entry, state.gate.prior);
  // De-dup before the byte-cap flush (#6500): the envelope validator refuses a
  // batch naming a page twice. The same generation is the same frozen rows, so
  // the newcomer is dropped; a different generation means the page moved
  // between the two reads, so the earlier entry publishes first (apply skips it
  // as stale) and the newcomer opens the next batch.
  const held = m.batch.find(e => e.slug === entry.slug);
  if (held) {
    if (held.generation === entry.generation) {
      state.result.pages_skipped_duplicate_listing = (state.result.pages_skipped_duplicate_listing ?? 0) + 1;
      log(`${entry.slug}: already frozen in this run's batch at the same generation; the second listing is dropped`);
      return;
    }
    await flushManagedBatch(state);
  }
  const bytes = jsonBytes(entry);
  const cap = Math.min(batchCaps.bytes, await conversationIntentByteLimit(m.engine) - 65_536);
  const facts = m.batch.reduce((n, held) => n + held.rows.length, entry.rows.length);
  if (m.batch.length && (m.bytes + bytes > cap || facts > BATCH_FACTS)) await flushManagedBatch(state);
  m.batch.push(entry);
  m.bytes += bytes;
  const factPages = m.batch.filter(e => e.rows.some(fact => !OUTCOME_SOURCES.has(fact.source))).length;
  if (m.batch.length >= batchCaps.pages || factPages >= batchCaps.factPages || m.bytes >= cap) await flushManagedBatch(state);
}

/** #7438: counts and logs a page's extracted claims left out because they match a purge tombstone, or were forgotten. */
export function notePurgedSkips(counters: { facts_skipped_purged?: number; facts_skipped_withdrawn?: number }, slug: string, skipped: number, withdrawn = 0): void {
  if (withdrawn) {
    counters.facts_skipped_withdrawn = (counters.facts_skipped_withdrawn ?? 0) + withdrawn;
    log(`${slug}: left out ${withdrawn} extracted fact(s) that were forgotten in this source`);
  }
  if (!skipped) return;
  counters.facts_skipped_purged = (counters.facts_skipped_purged ?? 0) + skipped;
  log(`${slug}: left out ${skipped} extracted fact(s) that match a purge tombstone (#7438)`);
}

/** Books one member's committed-batch result into the run's counters. */
function bookPage(state: ManagedRunState, result: ConversationPageResult): void {
  state.result.orphan_facts_cleaned += Number(result.deleted ?? 0);
  state.result.facts_inserted += Number(result.facts_inserted ?? 0);
  notePurgedSkips(state.result, result.slug, result.facts_skipped_purged ?? 0, result.facts_skipped_withdrawn);
  if (result.status === 'skipped') {
    state.result.pages_failed++;
    log(`${result.slug} changed during extraction (${result.reason}); its prior facts were kept and it stays unfinished for the next run`);
    return;
  }
  if (result.status === 'blocked') {
    state.result.pages_blocked = (state.result.pages_blocked ?? 0) + 1;
    log(`SKIP ${result.slug}: blocked at this page version (${result.reason}); no model call runs again until the page changes`);
    return;
  }
  if (result.page_outcome === 'non_extractable') { state.result.pages_marked_non_extractable++; return; }
  if (result.progress_cleared || result.progress_unsaved) return;
  if (result.partial_progress) {
    state.result.pages_partial = (state.result.pages_partial ?? 0) + 1;
    const cut = state.result.budget_cut_pages?.find(p => p.slug === result.slug);
    if (cut) cut.progress_saved = true;
    return;
  }
  state.result.pages_processed++;
  if (result.newest_end) state.cpMap.set(`${state.sourceId}|${result.slug}`, result.newest_end);
}

/**
 * Publishes the run's current batch as one request and books each member.
 * A batch still pending after the job's wait leaves its pages pending (the
 * next run replays it, no model call); a failed batch leaves them unfinished
 * (the next run resubmits or blocks them from the stored request).
 */
export async function flushManagedBatch(state: ManagedRunState, opts: { afterError?: boolean } = {}): Promise<void> {
  const m = state.managed;
  if (!m || !m.batch.length) return;
  // After a run-ending error the run's own error is the one reported; a flush failure only leaves the batch's pages unfinished.
  if (opts.afterError) return flushManagedBatch(state).catch((error: unknown) => {
    log(`the run's last batch did not publish (${error instanceof Error ? error.message : String(error)}); its pages stay unfinished`);
  });
  const pages = m.batch.splice(0);
  m.bytes = 0;
  await publishBatch(state, m, pages);
}

/**
 * One batch request. GBRA-130 A-51: a deterministic failure of more than one page is re-published in halves, so the
 * code is booked only against the page that fails alone and its batch-mates still commit in this run.
 */
async function publishBatch(state: ManagedRunState, m: ManagedConversationPublisher, pages: ConversationPageEntry[]): Promise<void> {
  try {
    const receipt = await submitConversationPages(m.engine, (await readyPublisher(m)).authority, pages);
    for (const result of receipt.pages as ConversationPageResult[]) {
      bookPage(state, result);
      const entry = pages.find(p => p.generation === result.generation);
      if (entry) await reconcileRetry(m.engine, entry, m.retryReceipts.get(entry), result.status);
    }
    log(`published ${pages.length} page(s) in batch request ${String(receipt.request_id)} (${Number(receipt.committed ?? 0)} committed, ${Number(receipt.skipped ?? 0)} skipped, ${Number(receipt.blocked ?? 0)} blocked)`);
  } catch (error) {
    if (!(error instanceof OperationError) || stopsRun(error)) throw error;
    const requestId = error.writeRequest?.request_id;
    if (error.code === 'write_pending') {
      if (requestId && pages.some(entry => m.retryReceipts.has(entry))) {
        const row = await getWriteRequest(m.engine, (await readyPublisher(m)).authority.writer.principal, requestId);
        if (row) for (const entry of pages) await reconcileRetry(m.engine, entry, m.retryReceipts.get(entry), 'pending', row.id);
      }
      state.result.pages_pending = (state.result.pages_pending ?? 0) + pages.length;
      log(`batch request ${requestId ?? ''} with ${pages.length} page(s) is accepted and still pending; rerun to confirm (the rerun replays it, no model call)`);
      return;
    }
    if (DETERMINISTIC_CODES.has(error.code) && pages.length > 1) {
      log(`batch request ${requestId ?? ''} with ${pages.length} page(s) failed (${error.code}); re-publishing it in halves so the code lands only on the page that fails alone`);
      const half = Math.ceil(pages.length / 2);
      await publishBatch(state, m, pages.slice(0, half));
      await publishBatch(state, m, pages.slice(half));
      return;
    }
    state.result.pages_failed += pages.length;
    log(`batch request ${requestId ?? ''} with ${pages.length} page(s) failed (${error.code}): ${error.message}; the next run ${DETERMINISTIC_CODES.has(error.code) ? 'blocks it until it changes' : error.detail === 'database_contention' ? 'reads them again, because nothing of them was stored' : 'resubmits their stored entries without model calls'}`);
  }
}
/** Managed admission backpressure and exhausted request ids stop the whole run, not one page. */
export function stopsRun(err: unknown): boolean {
  return (!!err && typeof err === 'object' && RUN_STOPPING.has(err))
    || (err instanceof OperationError && (err.code === 'maintenance_backpressure' || err.code === 'queue_capacity' || err.code === 'write_quota_exhausted' || err.code === 'write_capacity_backpressure'));
}
