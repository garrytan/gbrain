/**
 * Life Chronicle execution (#5876): run one ledger row to its outcome.
 *
 * Shared by the `chronicle` cycle phase and the `chronicle_extract` job
 * handler. Order: live-content check → time rules (shared eligibility) →
 * rolling daily reservation (automatic rows only, taken immediately before the
 * judge; attempts and retries count) → judge one immutable snapshot inside a
 * BudgetTracker scope labelled `chronicle:<trigger>` with the per-page cap →
 * explicit post-call budget check → publish with re-validation and
 * reconciliation → ledger outcome. An ended calendar invite takes the judge's
 * place with its deterministic projection (invite-projection.ts): no
 * reservation, no model call. A failed or superseded run never retires
 * the previous generation, and neither does an empty or partial one (#7013:
 * no events, a proposal dropped or capped, or a body longer than the judge
 * read, unless that window re-read the text of every live event, #8972); an
 * ineligible revision still retires it. A revision whose judge input matches
 * the input of the page's newest extracted generation makes no call and writes
 * nothing (#8972: a long page whose tail changed). A segmented page is never
 * materialized: the judge reads its compiled truth's first JUDGE_BODY_CHARS
 * and its last message time comes from a block-by-block parse
 * (segmentedJudgePage). The judge is asked once per input: the call is recorded
 * first and its answer stored before publishing (ai/paid-call.ts), so a retry
 * publishes the stored answer, and a call whose answer was lost ends as
 * `judge_outcome_unknown` until a person backfills the page.
 */
import { eventHeldElsewhereSql } from '../engine-sql/rename-derived-bindings.ts';
import type { BrainEngine } from '../engine.ts';
import { isSpendHookStop, SPEND_HOOK_RETRY_MS } from '../spend-hook/setting.ts';
import { BudgetTracker, type PricingOverrides } from '../budget/budget-tracker.ts';
import { recordOnTracker } from '../ai/budget-record.ts';
import { beginPaidCall, endPaidCall, mayAskAgain, readPaidCall, readPurgeEpoch, savePaidAnswer, type PaidCall, type PaidCallKey } from '../ai/paid-call.ts';
import { getCurrentBudgetTracker, withBudgetTracker } from '../ai/gateway.ts';
import type { ExtractAtomsCostGate } from '../cycle/extract-atoms-cost-gate.ts';
import type { MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import type { Page } from '../types.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { isSegmentedPage, withoutBody } from '../page-body/page-shape.ts';
import { bodyBlocks, truthLead } from '../page-body/segment-blocks.ts';
import { DAY_HEADER_RE } from '../conversation-parser/parse.ts';
import { CHRONICLE_DEFAULTS, CHRONICLE_EXTRACTOR_VERSION, type ChronicleLedgerRow } from './contract.ts';
import type { ChronicleReasonCode } from './reasons.ts';
import { EXCLUDE_PATTERNS_UNREADABLE, pageExclusionReason } from '../cycle/exclude-patterns.ts';
import { chronicleSettings, chronicleTz, type ChronicleSettings } from './config.ts';
import { pasteCarriedInto, typedLead } from '../transcripts/pasted-turns.ts';
import { stripProtectedFencesForLlmExtraction } from '../facts/durable-coverage.ts';
import { rethrowIfAborted } from '../abort-check.ts';
import { chroniclePageDate, isChronicleEligible } from './eligibility.ts';
import {
  allDroppedReason, buildChronicleEvents, chronicleEventCutoff, chronicleJudgeContext, chronicleJudgedInput, cutoffInputHash, isValidProposal, JUDGE_BODY_CHARS, lastMessageAt, replacesPreviousGeneration, typedJudgePage,
  type ChronicleDropCounts, type ChronicleJudge, type ChronicleJudgeResult,
} from './extract-events.ts';
import { endedInviteProposal, markInviteEvents } from './invite-projection.ts';
import { RETIRE_REASONS, reserveChronicleSlot } from './ledger.ts';
import { CAMPAIGN_PRICING_POLICY, rowMaxAttempts } from './campaign.ts';
import { CHRONICLE_RETIRED_BY, pinDepth, publishChronicleGeneration, type ChronicleDepthPin } from './publish.ts';
import { describeMalformedProposals, diagnoseMalformedProposals, type MalformedProposalDiagnostics } from './proposal-diagnostics.ts';
import { sha256 } from '../persistence/digest.ts';
import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';
import { settledTransaction, throughConnectionLoss } from '../settled-transaction.ts';

export interface ChronicleExecContext {
  engine: BrainEngine;
  settings: ChronicleSettings;
  judge: ChronicleJudge | null;
  gate: ExtractAtomsCostGate | null;
  pricingOverrides?: PricingOverrides;
  tz: string;
  now?: () => Date;
  signal?: AbortSignal;
  /** Managed maintenance authority of the row's source; null on an unmanaged brain. */
  maintenance: MaintenanceAuthority | null;
  /** BudgetTracker label; `chronicle:<trigger>` by default. */
  label?: string;
}

export type ChronicleRowOutcome =
  | { kind: 'waiting'; reason: string }
  | { kind: 'deferred'; reason: 'daily_limit' }
  | { kind: 'done'; state: ChronicleLedgerRow['state']; reason: string | null; judged: boolean;
      written: number; retired: number; costUsd: number | null; unpriced: boolean; dropped: ChronicleDropCounts;
      /** #7234: which check refused a `malformed_proposal` batch (fixed codes and counts, never values). */
      malformed?: MalformedProposalDiagnostics };

const CONFIG_BLOCKED = new Set(['judge_llm_unavailable', 'no_pricing']);
/** #8972: outcomes of a paid judge call that a re-judge of the same input would repeat; only these count toward the same-input cap. */
const SAME_INPUT_FAILURES = ['judge_truncated', 'judge_parse_failed', 'malformed_proposal', 'budget_exhausted', 'judge_refused'];
const LEASE_MS = 15 * 60_000;

function key(row: ChronicleLedgerRow) {
  return [row.source_id, Number(row.page_id), row.content_hash, CHRONICLE_EXTRACTOR_VERSION] as const;
}

/**
 * Lease one claimable row so a second executor (another host's cycle, a job) skips it. A
 * `--max-usd` campaign row (#6199) consumes its attempt here, atomically with the lease, and is
 * not claimable once its stamped attempts are used, so a crash between claim and outcome never
 * yields an extra paid attempt.
 */
export async function claimChronicleRow(engine: BrainEngine, row: ChronicleLedgerRow): Promise<ChronicleLedgerRow | null> {
  requireLegacyPart5Sql(engine, 'chronicleStore');
  const [claimed] = await engine.executeRaw<ChronicleLedgerRow>(
    `UPDATE chronicle_page_state SET next_attempt_at = now() + ($5::int * interval '1 millisecond'),
       attempts = attempts + CASE WHEN campaign_id IS NOT NULL AND state IN ('pending','failed') THEN 1 ELSE 0 END
      WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4 AND state=$6
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())
        AND NOT (campaign_id IS NOT NULL AND state IN ('pending','failed') AND attempts >= COALESCE(max_attempts, $7))
      RETURNING *`, [...key(row), LEASE_MS, row.state, CHRONICLE_DEFAULTS.maxAttempts]);
  return claimed ?? null;
}

/** Release a pending chronicle claim on worker abort (fenced to the claimed lease) so retries and chronicle cycle recover it. */
export async function releaseAbortedChronicleClaim(engine: BrainEngine, claimed: ChronicleLedgerRow): Promise<void> {
  const leaseIso = claimed.next_attempt_at instanceof Date
    ? claimed.next_attempt_at.toISOString()
    : typeof claimed.next_attempt_at === 'string'
      ? claimed.next_attempt_at
      : null;
  if (!leaseIso) return;
  requireLegacyPart5Sql(engine, 'chronicleStore');
  await engine.executeRaw(
    `UPDATE chronicle_page_state SET state='failed', reason='aborted', next_attempt_at=now(), updated_at=now()
      WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4
        AND state='pending' AND attempts <= $5
        AND next_attempt_at IS NOT NULL
        AND abs(extract(epoch from (next_attempt_at - $6::timestamptz))) < 0.01`,
    [...key(claimed), Number(claimed.attempts) + 1, leaseIso],
  );
}

/** A claimed row that belongs to a campaign: its attempt was consumed by the claim. */
function campaignAttempt(row: ChronicleLedgerRow): boolean {
  return row.campaign_id != null && (row.state === 'pending' || row.state === 'failed');
}

async function setNextAttempt(engine: BrainEngine, row: ChronicleLedgerRow, at: Date | null): Promise<void> {
  await engine.executeRaw(
    `UPDATE chronicle_page_state SET next_attempt_at=$5::timestamptz
      WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4`,
    [...key(row), at ? at.toISOString() : null]);
}

/** Adds one attempt's cost to the row, once per attempt. */
async function recordCost(engine: BrainEngine, row: ChronicleLedgerRow, attempt: number, costUsd: number | null | undefined): Promise<void> {
  if (costUsd == null) return;
  await engine.executeRaw(
    `UPDATE chronicle_page_state SET cost_usd=COALESCE(cost_usd, 0) + $5::numeric, cost_attempts=array_append(cost_attempts, $6::int)
        WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4 AND NOT ($6::int = ANY(cost_attempts))`,
    [...key(row), costUsd, attempt]);
}

/**
 * Record an attempt's outcome. Spend accumulates per attempt (#6199): keyed to `attempt`, so a
 * replayed completion adds nothing, and recorded even from a stale executor because the money was
 * spent. The outcome itself applies only while `attempt` is still the row's latest attempt, so a
 * completion arriving after its lease expired and another executor claimed the row is fenced.
 * Returns whether the outcome was applied.
 */
async function finish(engine: BrainEngine, row: ChronicleLedgerRow, attempt: number, patch: {
  state: ChronicleLedgerRow['state']; reason: string | null; nextAttemptAt: Date | null;
  costUsd?: number | null; unpriced?: boolean; events?: Array<{ slug: string; hash: string }>;
  judged?: ReturnType<typeof chronicleJudgedInput>;
  /** A revision replaced the row before this run judged it: keep what an earlier attempt judged (and its counted failures). */
  keepJudged?: boolean;
  /** This attempt was a paid judge call that ended in a SAME_INPUT_FAILURES outcome. */
  countFailure?: boolean;
}): Promise<boolean> {
  return settledTransaction(engine, async tx => {
    await recordCost(tx, row, attempt, patch.costUsd);
    const applied = await tx.executeRaw(
      `UPDATE chronicle_page_state SET state=$5, reason=$6, next_attempt_at=$7::timestamptz, unpriced=COALESCE($8::boolean, unpriced),
         event_slugs=COALESCE($9::text[], event_slugs), event_hashes=COALESCE($10::text[], event_hashes),
         judge_input_hash=CASE WHEN $15::boolean THEN judge_input_hash ELSE $12 END,
         judge_window_chars=CASE WHEN $15::boolean THEN judge_window_chars ELSE $13::int END,
         judge_window_hash=CASE WHEN $15::boolean THEN judge_window_hash ELSE $14 END,
         judge_input_failures=judge_input_failures + $16::int, updated_at=now()
        WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4 AND attempts=$11 RETURNING 1`,
      [...key(row), patch.state, patch.reason, patch.nextAttemptAt ? patch.nextAttemptAt.toISOString() : null, patch.unpriced ?? null,
        patch.events ? patch.events.map((e) => e.slug) : null, patch.events ? patch.events.map((e) => e.hash) : null, attempt,
        patch.judged?.inputHash ?? null, patch.judged?.window.length ?? null, patch.judged?.windowHash ?? null,
        patch.keepJudged === true, patch.countFailure ? 1 : 0]);
    return applied.length > 0;
  }, { unknown: (_value, error) => error as Error });
}

function backoff(attempts: number, now: Date, maxAttempts: number): Date | null {
  if (attempts >= maxAttempts) return null;
  return new Date(now.getTime() + Math.min(6 * 3_600_000, 5 * 60_000 * 2 ** Math.max(0, attempts - 1)));
}

/**
 * #8972: whether the page's newest generation was judged on exactly this input and its events still stand. The newest
 * generation is the extracted row of the latest decided revision, unless a later revision retired the page's events
 * (an ineligible revision, RETIRE_REASONS); events of it that a chronicle retirement removed since (a deleted and
 * restored page) mean the page needs judging again.
 */
async function judgedOnSameInput(engine: BrainEngine, row: ChronicleLedgerRow, inputHashes: string[]): Promise<boolean> {
  const [latest] = await engine.executeRaw<{ state: string; judge_input_hash: string | null; retired: boolean }>(
    `SELECT c.state, c.judge_input_hash, EXISTS (SELECT 1 FROM pages e WHERE e.source_id=c.source_id AND e.slug = ANY(c.event_slugs)
        AND e.deleted_at IS NOT NULL AND e.frontmatter->>'retired_by' = $6) AS retired
       FROM chronicle_page_state c
      WHERE c.source_id=$1 AND c.page_id=$2 AND c.extractor_version=$3 AND c.content_hash<>$4
        AND (c.state='extracted' OR (c.state='skipped' AND c.reason = ANY($5::text[])))
      ORDER BY c.decided_at DESC, c.updated_at DESC LIMIT 1`,
    [row.source_id, Number(row.page_id), CHRONICLE_EXTRACTOR_VERSION, row.content_hash, [...RETIRE_REASONS], CHRONICLE_RETIRED_BY]);
  return latest?.state === 'extracted' && latest.judge_input_hash != null && inputHashes.includes(latest.judge_input_hash) && !latest.retired;
}

/**
 * #14952: whether the page's extraction at this content reached a lower `chronicle.max_events_per_page` than `maxEvents`. The
 * stored judged-input hash covers the limit, and an extraction that dropped events over it wrote exactly that many, so the
 * hash made with the written count as the limit is the stored one. One that wrote exactly the limit and dropped nothing reads the same.
 */
export async function extractedAtLowerEventLimit(engine: BrainEngine, page: { sourceId: string; pageId: number; contentHash: string; slug: string }, maxEvents: number): Promise<boolean> {
  const [row] = await engine.executeRaw<{ judge_input_hash: string; written: number | string }>(
    `SELECT judge_input_hash, cardinality(event_hashes) AS written FROM chronicle_page_state
      WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4 AND state='extracted'
        AND judge_input_hash IS NOT NULL AND cardinality(event_hashes) BETWEEN 1 AND $5::int - 1`,
    [page.sourceId, page.pageId, page.contentHash, CHRONICLE_EXTRACTOR_VERSION, maxEvents]);
  if (!row) return false;
  const snapshot = await engine.readPageSnapshot(page.slug, { sourceId: page.sourceId });
  if (!snapshot || Number(snapshot.page.id) !== page.pageId || String(snapshot.page.content_hash ?? '') !== page.contentHash) return false;
  const pin = await pinDepth(engine, snapshot), tz = await chronicleTz(engine), judged = await judgePage(engine, snapshot);
  const context = chronicleJudgeContext(judged.page, judged.lastMessage);
  const { inputHash } = chronicleJudgedInput(context.input, { visibility: pin.visibility, incarnation: pin.incarnation, tz, maxEvents: Number(row.written) });
  return row.judge_input_hash === inputHash || row.judge_input_hash === cutoffInputHash(inputHash, chronicleEventCutoff(context, tz, new Date()));
}

/**
 * A page that moved to another source (persistence/page-move.ts) took its ledger along, but what its judge read is
 * recorded together with the source it was in. Input that still is the page's own is recorded again for the new source,
 * so nobody pays to have it judged a second time.
 */
export async function rebindJudgedInput(tx: BrainEngine, page: { id: number; slug: string }, sourceId: string, fromIncarnation: string): Promise<void> {
  if (!(await tx.executeRaw('SELECT 1 FROM chronicle_page_state WHERE source_id=$1 AND page_id=$2 AND judge_input_hash IS NOT NULL LIMIT 1', [sourceId, page.id])).length) return;
  const snapshot = await tx.readPageSnapshot(page.slug, { sourceId });
  if (!snapshot || Number(snapshot.page.id) !== page.id || isSegmentedPage(snapshot.page)) return;
  const pin = await pinDepth(tx, snapshot), tz = await chronicleTz(tx), { maxEventsPerPage: maxEvents } = await chronicleSettings(tx);
  const context = chronicleJudgeContext(snapshot.page);
  const [was, is] = [fromIncarnation, pin.incarnation].map(incarnation => chronicleJudgedInput(context.input, { visibility: pin.visibility, incarnation, tz, maxEvents }).inputHash) as [string, string];
  const cutoff = chronicleEventCutoff(context, tz, new Date());
  await tx.executeRaw(`UPDATE chronicle_page_state SET judge_input_hash = CASE judge_input_hash WHEN $3 THEN $4 ELSE $6 END
    WHERE source_id=$1 AND page_id=$2 AND judge_input_hash IN ($3, $5)`, [sourceId, page.id, was, is, cutoffInputHash(was, cutoff), cutoffInputHash(is, cutoff)]);
}

/**
 * #8972: paid attempts the page already spent on exactly this input without publishing it, this revision's own retries
 * included, so a judge that keeps failing on an unchanged window (output cap, malformed output, per-page cap) is paid
 * at most the attempt limit across revisions; `refused` when one of them was refused. Only attempts that ended in an
 * outcome a re-judge would repeat count (SAME_INPUT_FAILURES, each recorded in judge_input_failures): a judged run a
 * newer revision superseded, a provider or pricing that was not configured, or a chat error never exhausts the page.
 */
async function failedAttemptsOnSameInput(engine: BrainEngine, row: ChronicleLedgerRow, inputHash: string): Promise<{ attempts: number; refused: boolean }> {
  const [prior] = await engine.executeRaw<{ attempts: number | string | null; refused: boolean | null }>(
    `SELECT sum(judge_input_failures) AS attempts, bool_or(state='skipped' AND reason='judge_refused') AS refused FROM chronicle_page_state
      WHERE source_id=$1 AND page_id=$2 AND extractor_version=$3 AND judge_input_hash=$4`,
    [row.source_id, Number(row.page_id), CHRONICLE_EXTRACTOR_VERSION, inputHash]);
  return { attempts: Number(prior?.attempts ?? 0), refused: prior?.refused === true };
}

/**
 * #8972: whether a judge that read `window` (a body longer than the window) re-read every text the page's live events
 * came from. Fails closed: every live chronicle event of the page (named by its slug or recorded for it, and not another page's) must be one a ledger row of the page
 * recorded, and every such row must have recorded a judged window that `window` starts with. An event no row accounts
 * for, or a row recorded before the window was stored (or by an earlier extractor), keeps the generation additive (#7013).
 */
async function windowCoversLiveEvents(engine: BrainEngine, row: ChronicleLedgerRow, depthSlug: string, window: string): Promise<boolean> {
  const live = (await engine.executeRaw<{ slug: string }>(
    `SELECT p.slug FROM pages p WHERE p.source_id=$1 AND p.deleted_at IS NULL AND p.type='event'
        AND p.frontmatter->>'captured_via' LIKE 'life-chronicle:%'
        AND (
          (p.frontmatter->'event'->>'depth' = $2
            AND NOT ${eventHeldElsewhereSql('$1', "('depth:' || $2)", 'p.slug')}
            AND NOT EXISTS (
              SELECT 1 FROM chronicle_page_state oc
              WHERE oc.source_id = $1 AND oc.page_id <> $3 AND p.slug = ANY(oc.event_slugs)
            ))
          OR p.slug IN (
            SELECT i.item_key FROM derived_generations g
            JOIN derived_generation_items i ON i.generation_id = g.id
            WHERE g.source_id = $1 AND g.kind = 'chronicle_event' AND g.owner_key = 'depth:' || $2
              AND g.state = 'live' AND i.action <> 'retired'
          )
          OR p.slug IN (
            SELECT unnest(c.event_slugs) FROM chronicle_page_state c
            WHERE c.source_id = $1 AND c.page_id = $3
          )
        )`,
    [row.source_id, depthSlug, Number(row.page_id)])).map((r) => r.slug);
  if (!live.length) return true;
  const producers = await engine.executeRaw<{ event_slugs: string[]; judge_window_chars: number | null; judge_window_hash: string | null }>(
    `SELECT event_slugs, judge_window_chars, judge_window_hash FROM chronicle_page_state
      WHERE source_id=$1 AND page_id=$2 AND event_slugs && $3::text[]`,
    [row.source_id, Number(row.page_id), live]);
  const attributed = new Set(producers.flatMap((p) => p.event_slugs));
  return live.every((slug) => attributed.has(slug)) && producers.every((p) => p.judge_window_chars != null && p.judge_window_hash != null
    && Number(p.judge_window_chars) <= window.length && sha256(window.slice(0, Number(p.judge_window_chars))) === p.judge_window_hash);
}

/** Copy a child scope's spend onto the ambient tracker so an enclosing budget sees it. */
function propagateSpend(parent: BudgetTracker | null, child: BudgetTracker): void {
  if (!parent || parent === child) return;
  for (const m of child.snapshot().models) {
    recordOnTracker(parent, { modelId: m.model, inputTokens: m.input_tokens, outputTokens: m.output_tokens, label: 'chronicle', kind: 'chat' });
  }
}

type JudgeFailure = { state: 'failed' | 'skipped'; reason: ChronicleReasonCode; malformed?: MalformedProposalDiagnostics };

/** Classify a judge result or throw into the ledger vocabulary (E2/D5). */
function classifyJudge(result: ChronicleJudgeResult | null, thrown: unknown): JudgeFailure | null {
  if (thrown) {
    const budget = thrown as { tag?: string; reason?: string };
    if (budget.tag === 'BUDGET_EXHAUSTED') return { state: 'failed', reason: budget.reason === 'no_pricing' ? 'no_pricing' : 'budget_exhausted' };
    return { state: 'failed', reason: 'judge_chat_error' };
  }
  switch (result?.failure) {
    case undefined: break;
    case 'refused': return { state: 'skipped', reason: 'judge_refused' };
    case 'llm_unavailable': return { state: 'failed', reason: 'judge_llm_unavailable' };
    case 'chat_error': return { state: 'failed', reason: 'judge_chat_error' };
    case 'truncated': return { state: 'failed', reason: 'judge_truncated' };
    case 'parse_failed': return { state: 'failed', reason: 'judge_parse_failed' };
  }
  const events = Array.isArray(result?.events) ? result!.events : [];
  if (!events.every(isValidProposal)) return { state: 'failed', reason: 'malformed_proposal', malformed: diagnoseMalformedProposals(events) };
  return null;
}

/** The page the judge's input is built from: a segmented page's window (`bodyTruncated` when it is cut), else the page without its pastes (#13335). */
async function judgePage(engine: BrainEngine, snapshot: PageSnapshot): Promise<{ page: Page; lastMessage?: Date | null; bodyTruncated: boolean }> {
  return isSegmentedPage(snapshot.page) ? segmentedJudgePage(engine, snapshot.page) : typedJudgePage(engine, snapshot.page);
}

/** Run one claimed row. The caller claimed it (lease) and owns its outcome. */
export async function executeChronicleRow(ctx: ChronicleExecContext, row: ChronicleLedgerRow): Promise<ChronicleRowOutcome> {
  const { engine, settings } = ctx;
  const now = ctx.now?.() ?? new Date();
  const done = (state: ChronicleLedgerRow['state'], reason: string | null, extra: Partial<Extract<ChronicleRowOutcome, { kind: 'done' }>> = {}): ChronicleRowOutcome =>
    ({ kind: 'done', state, reason, judged: false, written: 0, retired: 0, costUsd: 0, unpriced: false, dropped: {}, ...extra });

  const purgeEpoch = await readPurgeEpoch(engine, row.source_id);
  const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id });
  if (!snapshot || Number(snapshot.page.id) !== Number(row.page_id)) {
    await finish(engine, row, row.attempts, { state: 'skipped', reason: 'page_missing', nextAttemptAt: null });
    return done('skipped', 'page_missing');
  }
  if (String(snapshot.page.content_hash ?? '') !== row.content_hash) {
    await finish(engine, row, row.attempts, { state: 'skipped', reason: 'superseded', nextAttemptAt: null, keepJudged: true });
    return done('skipped', 'superseded');
  }
  const pin = await pinDepth(engine, snapshot);

  // An ineligible revision of a page that once produced events retires them (E8). No model call.
  if (row.state === 'skipped') {
    const generation = await publishChronicleGeneration(engine, { sourceId: row.source_id, pin, events: [],
      decisionRequestId: null, replaces: true, proof: { kind: 'originIneligible', reason: String(row.reason) }, maintenance: ctx.maintenance, signal: ctx.signal });
    await setNextAttempt(engine, row, null);
    return done('skipped', row.reason, { retired: generation.retired.length });
  }
  const { judge, gate } = ctx;
  if (!judge || !gate) throw new Error('Chronicle extraction requires a chat judge and cost gate.');

  if (row.no_extract) {
    await finish(engine, row, row.attempts, { state: 'skipped', reason: 'no_extract', nextAttemptAt: null });
    return done('skipped', 'no_extract');
  }
  const { page, lastMessage, bodyTruncated: leadCut } = await judgePage(engine, snapshot);
  const auto = row.trigger === 'auto';
  // The length rule reads the stored page: short typed text beside a paste is judged, or its events would retire unread.
  const eligible = isChronicleEligible({
    type: page.type, slug: page.slug, title: page.title, body: isSegmentedPage(snapshot.page) ? undefined : snapshot.page.compiled_truth ?? '',
    dreamGenerated: page.frontmatter?.dream_generated === true,
    effectiveDate: page.effective_date ?? null, effectiveDateSource: page.effective_date_source ?? null,
    frontmatter: page.frontmatter ?? null, changedAt: row.decided_at,
  }, { now, recentDays: auto ? settings.recentDays : null, settleSeconds: auto ? settings.settleSeconds : null });
  if (!eligible.ok) {
    if ('wait' in eligible) {
      await setNextAttempt(engine, row, eligible.until);
      return { kind: 'waiting', reason: eligible.reason };
    }
    const reason = eligible.reason.startsWith('kind:') ? 'not_chronicle_shaped' : eligible.reason;
    const retire = (RETIRE_REASONS as readonly string[]).includes(reason);
    await finish(engine, row, row.attempts, { state: 'skipped', reason, nextAttemptAt: retire ? now : null });
    return done('skipped', reason);
  }

  const excluded = await pageExclusionReason(engine, snapshot.page);
  if (excluded === EXCLUDE_PATTERNS_UNREADABLE) {
    await setNextAttempt(engine, row, new Date(now.getTime() + LEASE_MS));
    return { kind: 'waiting', reason: excluded };
  }
  if (excluded !== null) {
    await finish(engine, row, row.attempts, { state: 'skipped', reason: excluded, nextAttemptAt: null });
    return done('skipped', excluded);
  }

  const judgeCtx = chronicleJudgeContext(page, lastMessage);
  const invite = endedInviteProposal(page, judgeCtx.attendees, now);
  // An ended invite's event is built from the page's header, so a cut body hides nothing from it.
  const bodyTruncated = leadCut || (judgeCtx.bodyTruncated && !invite);
  const inputOf = (input: typeof judgeCtx.input, of: ChronicleDepthPin) => chronicleJudgedInput(input,
    { visibility: of.visibility, incarnation: of.incarnation, tz: ctx.tz, maxEvents: settings.maxEventsPerPage });
  const judgedInput = inputOf(judgeCtx.input, pin);
  const cutoff = chronicleEventCutoff(judgeCtx, ctx.tz, now);
  // #8972: a revision changed only where the judge does not read (a long page's tail) would pay for the same answer.
  if (!invite && await judgedOnSameInput(engine, row, [judgedInput.inputHash, cutoffInputHash(judgedInput.inputHash, cutoff)])) {
    await finish(engine, row, row.attempts, { state: 'skipped', reason: 'judge_input_unchanged', nextAttemptAt: null, judged: judgedInput });
    return done('skipped', 'judge_input_unchanged');
  }
  /** The page was paid for but its answer is gone: its attempts are used up, so nothing but a new backfill picks it up again. */
  const paidForNothing = async (attempt: number, extra: Parameters<typeof done>[2] = {}, patch: Pick<Parameters<typeof finish>[3], 'costUsd' | 'unpriced' | 'events'> = {}) => {
    await settledTransaction(engine, async tx => {
      await finish(tx, row, attempt, { state: 'failed', reason: 'judge_outcome_unknown', nextAttemptAt: null, judged: judgedInput, ...patch });
      await tx.executeRaw(
        `UPDATE chronicle_page_state SET attempts=GREATEST(attempts, COALESCE(max_attempts, 0), $5::int)
          WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4 AND state='failed' AND reason='judge_outcome_unknown'`, [...key(row), CHRONICLE_DEFAULTS.maxAttempts]);
    }, { unknown: (_value, error) => error as Error });
    return done('failed', 'judge_outcome_unknown', extra);
  };
  // The question is asked once per input, whichever revision or attempt asks it.
  const paid: PaidCallKey | null = invite ? null : { phase: 'chronicle', sourceId: row.source_id, pageId: Number(row.page_id), inputHash: judgedInput.inputHash };
  const earlier: PaidCall = paid ? await readPaidCall(engine, paid) : { state: 'new' };
  if (earlier.state === 'unanswered') {
    // Another run may still be waiting for this answer; past its lease nothing can deliver it any more.
    const until = new Date(earlier.askedAt.getTime() + LEASE_MS);
    if (until > now) {
      await setNextAttempt(engine, row, until);
      return { kind: 'waiting', reason: 'judge_running' };
    }
    return paidForNothing(row.attempts);
  }
  if (!invite && auto && earlier.state === 'new') {
    const prior = await failedAttemptsOnSameInput(engine, row, judgedInput.inputHash);
    if (prior.refused || prior.attempts >= rowMaxAttempts(row)) {
      const reason = prior.refused ? 'judge_refused' : 'judge_input_failed';
      await finish(engine, row, row.attempts, { state: prior.refused ? 'skipped' : 'failed', reason, nextAttemptAt: null, judged: judgedInput });
      return done(prior.refused ? 'skipped' : 'failed', reason);
    }
  }
  if (auto && !invite && earlier.state === 'new' && !(await reserveChronicleSlot(engine, settings.dailyLimit, { sourceId: row.source_id, pageId: Number(row.page_id), contentHash: row.content_hash }))) {
    await setNextAttempt(engine, row, null);
    return { kind: 'deferred', reason: 'daily_limit' };
  }
  rethrowIfAborted(ctx.signal, 'chronicle_extract aborted');
  const attempts = campaignAttempt(row) ? row.attempts : (await engine.executeRaw<{ attempts: number }>(
    `UPDATE chronicle_page_state SET attempts=attempts+1 WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4 AND attempts=$5 RETURNING attempts`,
    [...key(row), row.attempts]))[0]?.attempts;
  // This run outlived its lease and another one counted its own attempt: the row is that run's now.
  if (attempts === undefined) return { kind: 'waiting', reason: 'judge_running' };
  const maxAttempts = rowMaxAttempts(row);
  // #6199: a campaign row runs under its stamped cap, whatever the settings or gate say now.
  const stampedCap = row.pricing_policy === CAMPAIGN_PRICING_POLICY && row.attempt_cap_usd != null ? Number(row.attempt_cap_usd) : undefined;

  const tracker = new BudgetTracker({
    // No retries inside one daily slot: a failed page is retried by its row, which takes a slot of its own (#13159).
    ...(auto && gate.enforceCap ? { providerRetries: 0 } : {}),
    maxCostUsd: stampedCap ?? (gate.enforceCap ? settings.jobBudgetUsd : undefined),
    label: ctx.label ?? `chronicle:${row.trigger}`,
    pricingOverrides: ctx.pricingOverrides,
  });
  let result: ChronicleJudgeResult | null = null;
  let thrown: unknown = null;
  const parent = getCurrentBudgetTracker();
  rethrowIfAborted(ctx.signal, 'chronicle_extract aborted');
  // A run that outlived its lease finds the row taken over (another attempt, or an outcome) and makes no call.
  const ticket = paid && earlier.state === 'new' ? await beginPaidCall(engine, paid, { contentHash: row.content_hash, purgeEpoch }, async tx => (await tx.executeRaw(
    `SELECT 1 FROM chronicle_page_state WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4 AND attempts=$5 AND state IN ('pending','failed') FOR UPDATE`,
    [...key(row), attempts])).length > 0) : null;
  if (paid && earlier.state === 'new' && !ticket) return { kind: 'waiting', reason: 'judge_running' };
  const answerId = ticket?.id ?? (earlier.state === 'answered' ? earlier.id : undefined);
  const forget = async () => {
    if (paid && answerId) await endPaidCall(engine, paid, answerId);
  };
  try {
    result = invite ? { events: [invite] } : earlier.state === 'answered' ? JSON.parse(earlier.answer) as ChronicleJudgeResult
      : await withBudgetTracker(tracker, () => judge(judgeCtx.input, { signal: ctx.signal }));
  } catch (error) {
    if (ctx.signal?.aborted || (error as Error)?.name === 'AbortError') {
      if (mayAskAgain(ctx.signal)) await forget();
      throw error;
    }
    if (isSpendHookStop(error)) {
      // A pause: nothing was bought, the attempt is given back and the row waits, instead of counting as the page's failure.
      await forget();
      await engine.executeRaw(`UPDATE chronicle_page_state SET attempts=GREATEST(attempts-1, 0), next_attempt_at=now() + ($5::int * interval '1 millisecond')
        WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND extractor_version=$4`, [...key(row), SPEND_HOOK_RETRY_MS]);
      throw error;
    }
    thrown = error ?? new Error('judge failed');
  } finally {
    propagateSpend(parent, tracker);
  }
  const models = tracker.snapshot().models;
  const unpriced = models.some((m) => m.cost_usd === null && m.calls > 0);
  const spend = { costUsd: unpriced ? null : tracker.totalSpent, unpriced };
  // A stored answer was paid for, and recorded, by the attempt that asked.
  const cost = earlier.state === 'answered' ? {} : spend;
  const judged = { judged: !invite && earlier.state === 'new', ...spend };

  // E4: gateway accounting defers a breach to the next reservation; check the cap explicitly.
  const overCap = tracker.cap !== undefined && tracker.totalSpent > tracker.cap;
  const failure: JudgeFailure | null = overCap && !thrown ? { state: 'failed', reason: 'budget_exhausted' } : classifyJudge(result, thrown);
  if (failure) {
    await forget();
    const next = failure.state === 'skipped' || CONFIG_BLOCKED.has(failure.reason) ? null : backoff(attempts, now, maxAttempts);
    await finish(engine, row, attempts, { state: failure.state, reason: failure.reason, nextAttemptAt: next, judged: invite ? undefined : judgedInput,
      countFailure: !invite && SAME_INPUT_FAILURES.includes(failure.reason), ...cost });
    if (!failure.malformed) return done(failure.state, failure.reason, judged);
    console.warn(`[chronicle] ${row.slug}: the judge's events failed validation (malformed_proposal: ${describeMalformedProposals(failure.malformed)}); nothing was written${next ? ' and the row retries with backoff' : ''}.`);
    return done(failure.state, failure.reason, { ...judged, malformed: failure.malformed });
  }

  if (paid && ticket) await savePaidAnswer(engine, paid, row.slug, ticket, JSON.stringify({ events: result?.events ?? [] }), {
    also: tx => recordCost(tx, row, attempts, spend.costUsd),
    // An edit below what the model reads leaves the question as it was.
    async sameInput(tx) {
      const current = await tx.readPageSnapshot(row.slug, { sourceId: row.source_id });
      if (!current || Number(current.page.id) !== Number(row.page_id)) return false;
      const read = await judgePage(tx, current);
      return inputOf(chronicleJudgeContext(read.page, read.lastMessage).input, await pinDepth(tx, current)).inputHash === judgedInput.inputHash;
    },
  });

  const proposals = result?.events ?? [];
  const built = buildChronicleEvents(proposals, judgeCtx,
    { slug: pin.slug, visibility: pin.visibility, contentHash: pin.contentHash }, { tz: ctx.tz, now, maxEvents: settings.maxEventsPerPage });
  const { events, dropped } = built;
  // #8972: a truncated generation that re-read the text of every live event is complete for what the page has produced.
  const truncated = bodyTruncated && !(replacesPreviousGeneration(built, false) && await windowCoversLiveEvents(engine, row, pin.slug, judgedInput.window));
  const publish = (over: Partial<Parameters<typeof publishChronicleGeneration>[1]> = {}) => throughConnectionLoss(engine, () => publishChronicleGeneration(engine, {
    sourceId: row.source_id, pin: answerId ? { ...pin, answerId } : pin, decisionRequestId: row.request_id, maintenance: ctx.maintenance, signal: ctx.signal,
    events: invite ? markInviteEvents(events) : events, replaces: replacesPreviousGeneration(built, truncated), ...over,
  }));
  let generation;
  try {
    generation = await publish();
  } catch (error) {
    if (ctx.signal?.aborted || (error as Error)?.name === 'AbortError') throw error;
    console.warn(`[chronicle] ${row.slug}: publishing events failed (${error instanceof Error ? error.message : String(error)}); the row retries with backoff. Run now: gbrain dream --phase chronicle`);
    await finish(engine, row, attempts, { state: 'failed', reason: 'publish_error', nextAttemptAt: backoff(attempts, now, maxAttempts), ...cost });
    return done('failed', 'publish_error', { ...judged, dropped });
  }
  const left = generation.superseded && paid ? await readPaidCall(engine, paid) : null;
  if (left?.state === 'unanswered' && left.id === answerId) {
    const ended = await paidForNothing(attempts, { ...judged, written: generation.written.length, dropped }, { ...cost, events: generation.written });
    // Events that were already live as proposed still get their generation, so they go when the page does.
    if (generation.written.length) await publish({ pin, replaces: false, adopt: true });
    return ended;
  }
  if (generation.superseded) {
    await finish(engine, row, attempts, { state: 'skipped', reason: 'superseded', nextAttemptAt: null, events: generation.written, judged: invite ? undefined : judgedInput, ...cost });
    // The stored answer stays: a revision that changed only what the judge does not read publishes it.
    return done('skipped', 'superseded', { ...judged, written: generation.written.length, dropped });
  }
  const reason = events.length > 0 ? null : proposals.length === 0 ? 'no_events' : allDroppedReason(dropped);
  // An ended invite's projection and a held result (nothing published) never stand for a judged input; a generation that
  // dropped future-dated proposals stands for it only until the screen's cutoff day moves.
  const applied = await finish(engine, row, attempts, { state: 'extracted', reason, nextAttemptAt: null, events: generation.written,
    judged: invite || generation.held ? undefined
      : dropped.future_dated ? { ...judgedInput, inputHash: cutoffInputHash(judgedInput.inputHash, cutoff) } : judgedInput, ...cost });
  // Another run took the row over meanwhile and still has to finish it: it uses this answer instead of paying for its own.
  if (applied) await forget();
  return done('extracted', reason, { ...judged, written: generation.written.length, retired: generation.retired.length, dropped });
}

export type { ChronicleDepthPin };

/**
 * A segmented page as the judge reads it, without materializing its body: `compiled_truth` is the truth's first
 * JUDGE_BODY_CHARS (all the judge and the length rule read), `bodyTruncated` whether the truth is longer than that,
 * and `lastMessage` the latest message time over the truth, parsed block by block; a block starting under a day header
 * from an earlier block parses with that header's date. When a paste starts in that lead or before it, the lead is the first
 * JUDGE_BODY_CHARS typed characters instead (#13335), collected in the same pass over the blocks; a table in it then counts as
 * a cut (typedJudgePage).
 */
async function segmentedJudgePage(engine: BrainEngine, stored: Page): Promise<{ page: Page; lastMessage: Date | null; bodyTruncated: boolean }> {
  const lead = await truthLead(engine, Number(stored.id), JUDGE_BODY_CHARS + 1);
  const carry = await pasteCarriedInto(engine, stored, lead);
  const typed = carry || lead.includes('<pasted_content') ? typedLead(JUDGE_BODY_CHARS + 1, carry) : null;
  let day = chroniclePageDate({ effectiveDate: stored.effective_date ?? null, effectiveDateSource: stored.effective_date_source ?? null,
    frontmatter: stored.frontmatter ?? null })?.toISOString().slice(0, 10);
  let lastMessage: Date | null = null;
  for await (const block of bodyBlocks(engine, stored, { regions: ['truth'] })) {
    typed?.push(block.text);
    const last = lastMessageAt(block.text, day);
    if (last && (!lastMessage || last > lastMessage)) lastMessage = last;
    for (const line of block.text.split('\n')) day = DAY_HEADER_RE.exec(line.trim())?.[1] ?? day;
  }
  const read = typed ? typed.end() : lead;
  const page = { ...withoutBody(stored), compiled_truth: read.slice(0, JUDGE_BODY_CHARS), timeline: '' } as Page;
  return { page, lastMessage, bodyTruncated: read.length > JUDGE_BODY_CHARS || (typed !== null && stripProtectedFencesForLlmExtraction(read) !== read) };
}
