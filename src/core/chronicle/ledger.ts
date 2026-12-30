/**
 * Life Chronicle ledger (#5876, E1/E3/E6): the write-time decision and the
 * durable record of each page content's extraction. See contract.ts for the
 * columns and reason codes.
 */
import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { WriteAuthority, WriteRequest } from '../persistence/model.ts';
import { derivedExtractionSkip } from '../persistence/derived-extraction-gate.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import type { BodyStorage } from '../page-body/types.ts';
import { CHRONICLE_ACTIVATED_AT_KEY, autoChronicleSetting, chronicleSettings, type ChronicleSettings } from './config.ts';
import { CHRONICLE_DEFAULTS, CHRONICLE_EXTRACTOR_VERSION, type ChronicleLedgerRow, type ChronicleTrigger } from './contract.ts';
import { isChronicleEligible, isChronicleShaped } from './eligibility.ts';
import { chronicleBackstopReceipt, type ChronicleBackstopReceipt, type ChronicleReasonCode, type ChronicleReasonContext } from './reasons.ts';

/** Publications that import page content and therefore carry a decision (C1); every other write only carries a waiting one along. */
const DECIDING_OPERATIONS = new Set(['put_page', 'capture', 'edit_page', 'append_page', 'restore_page', 'revert_version']);
const DECIDING_INTENTS = new Set(['managed_sync_import', 'connector_v2_import']);
/** Skip reasons after which an earlier extracted generation of the page is retired (E8). */
export const RETIRE_REASONS = ['not_chronicle_shaped', 'dream_generated', 'too_short', 'retired_page'] as const;
/** SQL predicate matching a newer generation that either extracted or retired this page's earlier events (A→B→A). */
export const SUPERSEDED_EXTRACTION_SQL = `(newer.state='extracted' OR (newer.state='skipped' AND newer.next_attempt_at IS NULL AND newer.reason IN (${RETIRE_REASONS.map(r => `'${r}'`).join(',')})))`;

export interface ChronicleDecisionPage {
  type: string;
  slug: string;
  title?: string | null;
  /** For a segmented page, its `truth_lead` (the page row has no `compiled_truth`). */
  compiled_truth?: string | null;
  body_storage?: BodyStorage | null;
  body_bytes?: number | null;
  frontmatter?: Record<string, unknown> | null;
  effective_date?: Date | string | null;
  effective_date_source?: string | null;
}

export type ChronicleDecision =
  | { state: 'pending'; reason: null; nextAttemptAt: Date }
  | { state: 'pending'; reason: 'not_yet_happened'; nextAttemptAt: Date }
  | { state: 'skipped'; reason: ChronicleReasonCode | string; nextAttemptAt: null };

/**
 * The automatic-path decision for one revision of a chronicle-shaped page.
 * `authority` is the writer (null for trusted local unmanaged scans). The
 * time rules come from the shared eligibility function; the settle window
 * and the invite end become the row's `next_attempt_at`.
 */
export function decideChronicle(input: {
  page: ChronicleDecisionPage; authority: Pick<WriteAuthority, 'restrictedNamespace' | 'delegated' | 'slugPrefixes' | 'operations'> | null;
  noExtract: boolean; enabled: boolean; settings: Pick<ChronicleSettings, 'recentDays' | 'settleSeconds'>; now: Date;
  /** The stored auto_chronicle word was neither true nor false (reads as off). */
  invalidSetting?: boolean;
}): ChronicleDecision {
  const skip = (reason: string): ChronicleDecision => ({ state: 'skipped', reason, nextAttemptAt: null });
  if (!input.enabled) return skip(input.invalidSetting ? 'auto_chronicle_invalid' : 'auto_chronicle_off');
  if (input.noExtract) return skip('no_extract');
  const confined = input.authority ? derivedExtractionSkip(input.authority) : null;
  if (confined) return skip(confined);
  const { page } = input;
  const eligible = isChronicleEligible({
    type: page.type as never, slug: page.slug, title: page.title, body: page.compiled_truth ?? '',
    dreamGenerated: page.frontmatter?.dream_generated === true,
    effectiveDate: page.effective_date ?? null, effectiveDateSource: page.effective_date_source ?? null,
    frontmatter: page.frontmatter ?? null,
  }, { now: input.now, recentDays: input.settings.recentDays });
  if (!eligible.ok) {
    if ('wait' in eligible) {
      return { state: 'pending', reason: 'not_yet_happened', nextAttemptAt: new Date(eligible.until.getTime() + input.settings.settleSeconds * 1000) };
    }
    return skip(eligible.reason.startsWith('kind:') ? 'not_chronicle_shaped' : eligible.reason);
  }
  return { state: 'pending', reason: null, nextAttemptAt: new Date(input.now.getTime() + input.settings.settleSeconds * 1000) };
}

/**
 * The `chronicle_backstop` receipt for a decision: built by reasons.ts from the one reason table
 * (stored fix Actions, rendered here with this page's source, today's date and the brain's limits).
 */
export function chronicleReceipt(decision: Pick<ChronicleDecision, 'state' | 'reason'>,
  ctx: ChronicleReasonContext & { dailyRemaining?: number }): ChronicleBackstopReceipt | undefined {
  return chronicleBackstopReceipt(decision, ctx);
}

/** Automatic judge calls left in the rolling 24 h window. */
export async function chronicleDailyRemaining(engine: BrainEngine, limit: number): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number | string }>(
    "SELECT count(*) AS n FROM chronicle_judge_reservations WHERE reserved_at > now() - interval '24 hours'");
  return Math.max(0, limit - Number(row?.n ?? 0));
}

/**
 * E3: take one automatic judge slot immediately before the call. Serialized
 * across every executor by a transaction-scoped advisory lock, so concurrent
 * hosts cannot both take the last slot. false = the limit is used up.
 */
export async function reserveChronicleSlot(engine: BrainEngine, limit: number,
  key: { sourceId: string; pageId: number; contentHash: string }): Promise<boolean> {
  return engine.transaction(async (tx) => {
    await tx.executeRaw("SELECT pg_advisory_xact_lock(hashtext('gbrain:chronicle:daily_reservation'))");
    const [row] = await tx.executeRaw<{ n: number | string }>(
      "SELECT count(*) AS n FROM chronicle_judge_reservations WHERE reserved_at > now() - interval '24 hours'");
    if (Number(row?.n ?? 0) >= limit) return false;
    await tx.executeRaw('INSERT INTO chronicle_judge_reservations (source_id, page_id, content_hash) VALUES ($1, $2, $3)',
      [key.sourceId, key.pageId, key.contentHash]);
    return true;
  });
}

/** Reservations older than the window serve nothing; keep two days for doctor. */
export async function pruneChronicleReservations(engine: BrainEngine): Promise<void> {
  await engine.executeRaw("DELETE FROM chronicle_judge_reservations WHERE reserved_at < now() - interval '48 hours'");
}

export interface ChronicleRowWrite {
  sourceId: string;
  pageId: number;
  contentHash: string;
  slug: string;
  state: 'pending' | 'skipped';
  reason: string | null;
  trigger: ChronicleTrigger;
  principalKind?: string | null;
  principalId?: string | null;
  requestId?: string | null;
  noExtract?: boolean;
  nextAttemptAt: Date | null;
}

/** Whether a decision for content that already has a row `c` may replace that row; the rules are upsertChronicleRow's. */
const REPLACEABLE_ROW_SQL = `NOT (EXCLUDED.trigger='auto' AND c.trigger='backfill' AND c.state IN ('pending','failed'))
       AND (c.state <> 'extracted' OR EXISTS (SELECT 1 FROM chronicle_page_state newer
         WHERE newer.source_id=c.source_id AND newer.page_id=c.page_id AND newer.content_hash<>c.content_hash
           AND ${SUPERSEDED_EXTRACTION_SQL} AND newer.updated_at > c.updated_at))`;

/**
 * Record a decision. An extracted row stays extracted unless a later
 * generation of the page was extracted after it (A→B→A re-extracts A once,
 * E9); a pending or failed backfill row is never overwritten by an
 * automatic decision. A new decision leaves any `--max-usd` campaign
 * (#6199): its stamp is cleared, and only campaign.ts writes one.
 */
export async function upsertChronicleRow(engine: BrainEngine, w: ChronicleRowWrite): Promise<boolean> {
  const written = await engine.executeRaw(
    `INSERT INTO chronicle_page_state AS c (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger,
       principal_kind, principal_id, request_id, no_extract, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::uuid, $12, $13::timestamptz)
     ON CONFLICT (source_id, page_id, content_hash, extractor_version) DO UPDATE SET
       slug=EXCLUDED.slug, state=EXCLUDED.state, reason=EXCLUDED.reason, trigger=EXCLUDED.trigger,
       principal_kind=EXCLUDED.principal_kind, principal_id=EXCLUDED.principal_id, request_id=EXCLUDED.request_id,
       no_extract=EXCLUDED.no_extract, next_attempt_at=EXCLUDED.next_attempt_at, decided_at=now(), updated_at=now(),
       campaign_id=NULL, attempt_cap_usd=NULL, max_attempts=NULL, pricing_policy=NULL, campaign_max_usd=NULL
     WHERE ${REPLACEABLE_ROW_SQL}
     RETURNING page_id`,
    [w.sourceId, w.pageId, w.contentHash, CHRONICLE_EXTRACTOR_VERSION, w.slug, w.state, w.reason, w.trigger,
      w.principalKind ?? null, w.principalId ?? null, w.requestId ?? null, w.noExtract === true,
      w.nextAttemptAt ? w.nextAttemptAt.toISOString() : null]);
  return written.length > 0;
}

/**
 * #9636, #14088: a write that decides nothing about extraction (a link, a tag, a timeline entry, a lint fix) publishes new
 * content, and the queue is keyed by content. When the page's latest decision still waits to run or to be retried, the new
 * content takes it over as it stands: the first writer's grant, the settle time, the retry count and date, and a backfill's
 * cap. The executor rechecks eligibility before any call. The row of the replaced content stays for the spend it recorded.
 */
async function carryWaitingChronicleRow(tx: BrainEngine, sourceId: string, page: PageSnapshot['page']): Promise<void> {
  await tx.executeRaw(
    `INSERT INTO chronicle_page_state AS c (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger,
       principal_kind, principal_id, request_id, no_extract, attempts, next_attempt_at, decided_at,
       campaign_id, attempt_cap_usd, max_attempts, pricing_policy, campaign_max_usd)
     SELECT w.source_id, w.page_id, $3, w.extractor_version, $5, w.state, w.reason, w.trigger,
       w.principal_kind, w.principal_id, w.request_id, w.no_extract, w.attempts, w.next_attempt_at, w.decided_at,
       w.campaign_id, w.attempt_cap_usd, w.max_attempts, w.pricing_policy, w.campaign_max_usd
       FROM (SELECT * FROM chronicle_page_state
         WHERE source_id=$1 AND page_id=$2 AND extractor_version=$4 AND reason IS DISTINCT FROM 'superseded'
         ORDER BY decided_at DESC, updated_at DESC LIMIT 1) w
      WHERE w.content_hash <> $3 AND NOT w.no_extract
        AND (w.state='pending' OR (w.state='failed' AND w.attempts < COALESCE(w.max_attempts, $6)
          AND (w.next_attempt_at IS NOT NULL OR w.reason IN ('judge_llm_unavailable','no_pricing'))))
     ON CONFLICT (source_id, page_id, content_hash, extractor_version) DO UPDATE SET
       slug=EXCLUDED.slug, state=EXCLUDED.state, reason=EXCLUDED.reason, trigger=EXCLUDED.trigger,
       principal_kind=EXCLUDED.principal_kind, principal_id=EXCLUDED.principal_id, request_id=EXCLUDED.request_id,
       no_extract=EXCLUDED.no_extract, attempts=GREATEST(c.attempts, EXCLUDED.attempts), next_attempt_at=EXCLUDED.next_attempt_at,
       decided_at=EXCLUDED.decided_at, updated_at=now(), campaign_id=EXCLUDED.campaign_id, attempt_cap_usd=EXCLUDED.attempt_cap_usd,
       max_attempts=EXCLUDED.max_attempts, pricing_policy=EXCLUDED.pricing_policy, campaign_max_usd=EXCLUDED.campaign_max_usd
     WHERE ${REPLACEABLE_ROW_SQL}`,
    [sourceId, Number(page.id), String(page.content_hash), CHRONICLE_EXTRACTOR_VERSION, page.slug, CHRONICLE_DEFAULTS.maxAttempts]);
}

/** Does an extracted generation with events exist for this page, reopened ones included (so an ineligible revision must retire it)? */
async function hasExtractedEvents(engine: BrainEngine, sourceId: string, pageId: number): Promise<boolean> {
  return await engine.hasExtractedEvents(sourceId, pageId) || (await engine.executeRaw(
    "SELECT 1 FROM chronicle_page_state WHERE source_id=$1 AND page_id=$2 AND state IN ('pending','failed') AND cardinality(event_hashes) > 0 LIMIT 1",
    [sourceId, pageId])).length > 0;
}

/** Record a skipped decision and schedule retirement of the page's earlier automatic events when it has any. */
async function recordSkip(engine: BrainEngine, base: Omit<ChronicleRowWrite, 'state' | 'reason' | 'nextAttemptAt'>, reason: string): Promise<void> {
  const retire = (RETIRE_REASONS as readonly string[]).includes(reason) && await hasExtractedEvents(engine, base.sourceId, base.pageId);
  await upsertChronicleRow(engine, { ...base, state: 'skipped', reason, nextAttemptAt: retire ? new Date() : null });
}

/** #14952: let the next decision replace an extracted row; its events stay live, and recorded on it, until the page is extracted again. */
export async function reopenExtractedRow(engine: BrainEngine, page: { sourceId: string; pageId: number; contentHash: string }): Promise<void> {
  await engine.executeRaw(
    `UPDATE chronicle_page_state SET state='skipped', reason='superseded', next_attempt_at=NULL, updated_at=now()
      WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4 AND state='extracted'`,
    [page.sourceId, page.pageId, page.contentHash, CHRONICLE_EXTRACTOR_VERSION]);
}

type DecidingRequest = Pick<WriteRequest, 'id' | 'source_id' | 'slug'> & Partial<Pick<WriteRequest, 'operation' | 'intent' | 'authority' | 'principal_kind' | 'principal_id'>>;

/**
 * E1: inside the publication transaction, record the decision for the
 * published revision and put the receipt hint on the request outcome
 * (`chronicle_backstop`). Pages that are not chronicle-shaped get neither,
 * unless an earlier revision produced events that must now be retired.
 */
export async function recordChronicleDecision(tx: BrainEngine, row: DecidingRequest, snapshot: PageSnapshot | null,
  outcome: Record<string, unknown>): Promise<void> {
  if (!snapshot || snapshot.page.deleted_at || !snapshot.page.content_hash || !row.operation) return;
  const kind = typeof row.intent?.kind === 'string' ? row.intent.kind : null;
  const page = snapshot.page;
  if (!DECIDING_OPERATIONS.has(row.operation) && !(row.operation === 'submit_job' && kind && DECIDING_INTENTS.has(kind))) {
    return carryWaitingChronicleRow(tx, row.source_id, page);
  }
  const base = { sourceId: row.source_id, pageId: Number(page.id), contentHash: String(page.content_hash), slug: page.slug,
    trigger: 'auto' as const, principalKind: row.principal_kind ?? null, principalId: row.principal_id ?? null, requestId: row.id };
  if (!isChronicleShaped(page.type, page.slug)) {
    if (await hasExtractedEvents(tx, base.sourceId, base.pageId)) await recordSkip(tx, base, 'not_chronicle_shaped');
    return;
  }
  const processing = row.intent?.processingOptions as { noExtract?: unknown } | undefined;
  const noExtract = processing?.noExtract === true;
  const [enabledRaw, settings] = await Promise.all([tx.getConfig('auto_chronicle').catch(() => null), chronicleSettings(tx)]);
  // The first decision after the upgrade activates the automatic path; earlier revisions stay history.
  if (!settings.activatedAt) {
    await tx.executeRaw("INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", [CHRONICLE_ACTIVATED_AT_KEY, new Date().toISOString()]);
  }
  const now = new Date();
  const setting = autoChronicleSetting(enabledRaw);
  const decisionPage: ChronicleDecisionPage = isSegmentedPage(page) ? { type: page.type, slug: page.slug, title: page.title, frontmatter: page.frontmatter,
    effective_date: page.effective_date, effective_date_source: page.effective_date_source, body_storage: page.body_storage, body_bytes: page.body_bytes,
    compiled_truth: (await tx.executeRaw<{ truth_lead: string | null }>('SELECT truth_lead FROM pages WHERE id=$1', [page.id]))[0]?.truth_lead } : page;
  const decision = decideChronicle({ page: decisionPage, authority: row.authority ?? null, noExtract,
    enabled: setting === 'on', invalidSetting: setting === 'invalid', settings, now });
  const receiptCtx: ChronicleReasonContext = { sourceId: base.sourceId, since: now.toISOString().slice(0, 10),
    dailyLimit: settings.dailyLimit, recentDays: settings.recentDays };
  if (decision.state === 'skipped') await recordSkip(tx, { ...base, noExtract }, String(decision.reason));
  else if (!(await upsertChronicleRow(tx, { ...base, noExtract, state: 'pending', reason: decision.reason, nextAttemptAt: decision.nextAttemptAt }))) {
    // The content's current generation is already extracted (or queued by backfill): say so, not "pending".
    const kept = await readChronicleRow(tx, base);
    if (kept?.state === 'extracted') {
      outcome.chronicle_backstop = chronicleReceipt({ state: 'skipped', reason: 'already_extracted' }, receiptCtx);
      return;
    }
  }
  const dailyRemaining = decision.state === 'pending' && decision.reason === null ? await chronicleDailyRemaining(tx, settings.dailyLimit) : undefined;
  outcome.chronicle_backstop = chronicleReceipt(decision, { ...receiptCtx, dailyRemaining });
}

export async function readChronicleRow(engine: BrainEngine, key: { sourceId: string; pageId: number; contentHash: string }): Promise<ChronicleLedgerRow | null> {
  const [row] = await engine.executeRaw<ChronicleLedgerRow>(
    'SELECT * FROM chronicle_page_state WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4',
    [key.sourceId, key.pageId, key.contentHash, CHRONICLE_EXTRACTOR_VERSION]);
  return row ?? null;
}
