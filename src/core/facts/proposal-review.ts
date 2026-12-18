/**
 * Owner actions on ambiguous-band review proposals (`gbrain decide proposals`).
 *
 * withdraw: accepting re-checks that the anchor is still withdrawn and the
 * candidate is still active with unchanged text, then withdraws the candidate
 * through the ordinary `forget` operation (same fence strike, ledger row and
 * page invalidation as a manual forget) with a request id derived from the
 * proposal, so a crash between the forget and the status change replays the
 * same withdrawal instead of making a second one. The withdrawal ledger is
 * durable, so there is no undo. duplicate kinds: accepting runs the handler the
 * owning subsystem registered, or records the owner's verdict when none is.
 * Accept claims the proposal (`pending` -> `accepting`) before acting, so a
 * concurrent reject refuses; an `accepting` proposal (a concurrent, pending, or
 * crashed accept) resumes, and only one accept records the outcome.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { loadConfig, type GBrainConfig } from '../config.ts';
import { withdrawalCoversFactSql } from '../access/member-facts.ts';
import { cliRenderContext } from '../agent-output.ts';
import { pinRouting } from '../fix-routing.ts';
import { currentCliWriteWait, pendingReceiptOf, pollCommand } from '../persistence/write-wait.ts';
import { shellQuote } from '../shell-quote.ts';
import type { WriteReceipt } from '../persistence/types.ts';
import {
  getReviewProposal, listReviewProposals, reviewAcceptHandler, transitionReviewProposal, type ReviewProposalRow,
} from '../ai/decide/review-lane.ts';

export interface ReviewActionResult {
  id: string;
  action: 'accept' | 'reject' | 'undo';
  status: 'accepted' | 'accepted_no_action' | 'pending' | 'rejected' | 'stale' | 'refused' | 'not_found';
  reason?: string;
  fix?: string;
  request_id?: string;
  write_request?: WriteReceipt;
}

/** Deterministic UUID (v4 layout) for the forget a withdraw proposal performs (attempt 0 is the canonical id; retries after confirmed terminal failures advance attempt). */
export function reviewRequestId(id: number, attempt = 0): string {
  const seed = attempt > 0 ? `decide-review:${id}:attempt:${attempt}` : `decide-review:${id}`;
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function staleReason(engine: BrainEngine, p: ReviewProposalRow): Promise<string | null> {
  if (p.kind !== 'withdraw') return null;
  const [anchor] = await engine.executeRaw<{ withdrawn: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility
        AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact))
        AND ${withdrawalCoversFactSql('w', 'f')}) AS withdrawn
       FROM facts f WHERE f.id = $1 AND f.source_id = $2`, [Number(p.a_ref), p.source_id]);
  if (!anchor?.withdrawn) return 'the withdrawn claim is no longer withdrawn';
  const [candidate] = await engine.executeRaw<{ active: boolean; text_hash: string }>(
    `SELECT (expired_at IS NULL AND (valid_until IS NULL OR valid_until > now())) AS active, md5(fact) AS text_hash
       FROM facts WHERE id = $1 AND source_id = $2`, [Number(p.b_ref), p.source_id]);
  if (!candidate?.active) return 'the affected fact is no longer active';
  let expected: string | null = null;
  try { expected = (JSON.parse(p.receipt ?? '{}') as { candidate_hash?: string | null }).candidate_hash ?? null; } catch { expected = null; }
  if (expected && expected !== candidate.text_hash) return 'the affected fact changed since it was reviewed';
  return null;
}

type WithdrawCommitState = 'accepted' | 'not_expired' | 'in_flight' | 'failed' | 'none';

/** Inspect whether this review proposal's withdrawal already committed, is in flight, or failed terminally, without writing. */
async function withdrawCommitState(engine: BrainEngine, p: ReviewProposalRow): Promise<{ state: WithdrawCommitState; failedAttempts: number }> {
  const [row] = await engine.executeRaw<{
    fact_done: boolean;
    committed_expired: boolean | null;
    committed_not_expired: boolean | null;
    in_flight: boolean | null;
    failed_attempts: number | string | null;
  }>(
    `SELECT EXISTS (
        SELECT 1 FROM facts
         WHERE id = $1 AND source_id = $2 AND expired_at IS NOT NULL
           AND strpos(COALESCE(context, ''), $3) > 0
      ) AS fact_done,
      req.committed_expired,
      req.committed_not_expired,
      req.in_flight,
      req.failed_attempts
     FROM (SELECT 1) AS _probe
     LEFT JOIN LATERAL (
       SELECT
         bool_or(state = 'committed' AND (outcome->>'expired') = 'true') AS committed_expired,
         bool_or(state = 'committed' AND COALESCE(outcome->>'expired', '') <> 'true') AS committed_not_expired,
         bool_or(state IN ('queued', 'running', 'recovering', 'deferred')) AS in_flight,
         count(*) FILTER (WHERE state IN ('failed', 'conflict', 'cancelled'))::int AS failed_attempts
       FROM persistence_requests
       WHERE operation = 'forget' AND source_id = $2
         AND principal_kind = 'local_cli'
         AND COALESCE(outcome->>'id', intent->>'id') = $5
         AND (request_id = $4::uuid OR strpos(COALESCE(intent->>'reason', outcome->>'reason', ''), $3) > 0)
     ) req ON TRUE`,
    [Number(p.b_ref), p.source_id, `(review r${p.id})`, reviewRequestId(p.id), String(p.b_ref)],
  );
  const failedAttempts = Number(row?.failed_attempts ?? 0);
  if (row?.fact_done || row?.committed_expired) return { state: 'accepted', failedAttempts };
  if (row?.in_flight) return { state: 'in_flight', failedAttempts };
  if (row?.committed_not_expired) return { state: 'not_expired', failedAttempts };
  if (failedAttempts > 0) return { state: 'failed', failedAttempts };
  return { state: 'none', failedAttempts: 0 };
}

export function pendingReviewAcceptResult(id: string, receipt: WriteReceipt, fix?: { argv?: readonly string[] }): ReviewActionResult {
  const { routing } = cliRenderContext();
  const poll = pollCommand(receipt.request_id, fix, routing);
  const resume = pinRouting(['gbrain', 'decide', 'proposals', 'accept', id], routing).map(shellQuote).join(' ');
  return {
    id,
    action: 'accept',
    status: 'pending',
    reason: 'write_pending',
    request_id: receipt.request_id,
    write_request: receipt,
    fix: `The withdrawal write is accepted and still committing (request ${receipt.request_id}). Check with ${poll} or re-run ${resume} once it commits.`,
  };
}

/**
 * Reconcile `accepting` withdraw review proposals whose forget already committed
 * (or whose target became stale while not in flight) without submitting any new
 * writes. Compare-and-set transitions keep concurrent reconcilers safe.
 */
export async function reconcileAcceptingReviewProposals(
  engine: BrainEngine,
  opts: { sourceId?: string } = {},
): Promise<ReviewActionResult[]> {
  const rows = (await listReviewProposals(engine, { status: 'accepting' }))
    .filter((r) => r.kind === 'withdraw' && (opts.sourceId === undefined || r.source_id === opts.sourceId));
  const results: ReviewActionResult[] = [];
  for (const p of rows) {
    const ref = `r${p.id}`;
    const { state } = await withdrawCommitState(engine, p);
    if (state === 'accepted') {
      if (await transitionReviewProposal(engine, p.id, 'accepting', 'accepted')) {
        results.push({ id: ref, action: 'accept', status: 'accepted' });
      }
      continue;
    }
    if (state === 'in_flight') continue;
    const stale = await staleReason(engine, p);
    if (!stale) continue;
    const { state: recheck } = await withdrawCommitState(engine, p);
    if (recheck === 'accepted') {
      if (await transitionReviewProposal(engine, p.id, 'accepting', 'accepted')) {
        results.push({ id: ref, action: 'accept', status: 'accepted' });
      }
      continue;
    }
    if (recheck === 'in_flight') continue;
    if (await transitionReviewProposal(engine, p.id, 'accepting', 'stale')) {
      results.push({ id: ref, action: 'accept', status: 'stale', reason: stale });
    }
  }
  return results;
}

export async function acceptReviewProposal(
  engine: BrainEngine,
  id: number,
  opts?: { writeWaitMs?: number },
): Promise<ReviewActionResult> {
  const ref = `r${id}`;
  let p = await getReviewProposal(engine, id);
  if (!p) return { id: ref, action: 'accept', status: 'not_found' };
  // Resolve and validate writeWaitMs before mutating proposal status so invalid CLI/env wait settings fail cleanly.
  const writeWaitMs = p.kind === 'withdraw' ? (opts?.writeWaitMs ?? currentCliWriteWait().waitMs) : undefined;
  // Claim first so a concurrent reject loses cleanly; an 'accepting' row (a concurrent, pending, or crashed accept) resumes.
  if (p.status === 'pending' && !(await transitionReviewProposal(engine, id, 'pending', 'accepting'))) p = (await getReviewProposal(engine, id))!;
  else if (p.status === 'pending') p = { ...p, status: 'accepting' };
  if (p.status !== 'accepting') return { id: ref, action: 'accept', status: 'refused', reason: `proposal is ${p.status}` };
  const finish = async (status: 'accepted' | 'accepted_no_action' | 'stale', reason?: string): Promise<ReviewActionResult> => {
    if (!(await transitionReviewProposal(engine, id, 'accepting', status))) {
      const now = await getReviewProposal(engine, id);
      return { id: ref, action: 'accept', status: 'refused', reason: `proposal is ${now?.status ?? 'gone'}` };
    }
    return { id: ref, action: 'accept', status, ...(reason ? { reason } : {}) };
  };
  if (p.kind !== 'withdraw') {
    const handler = reviewAcceptHandler(p.kind);
    if (!handler) return finish('accepted_no_action', 'verdict recorded; no merge or link handler is registered in this build');
    const out = await handler(engine, p);
    return finish(out.status, out.detail);
  }
  // A previous accept that withdrew the fact but stopped before the status change: finish it without a new write.
  const before = await withdrawCommitState(engine, p);
  if (before.state === 'accepted') return finish('accepted');
  if (before.state !== 'in_flight') {
    const stale = await staleReason(engine, p);
    if (stale) {
      const recheck = await withdrawCommitState(engine, p);
      if (recheck.state === 'accepted') return finish('accepted');
      if (recheck.state !== 'in_flight') return finish('stale', stale);
    }
  }
  const { submitForgetMutation } = await import('../persistence/memory-mutations.ts');
  const { runMemoryWrite } = await import('../persistence/verb-errors.ts');
  const config = loadConfig() ?? ({ engine: engine.kind } as GBrainConfig);
  const attempt = before.state === 'failed' ? before.failedAttempts : 0;
  let forgetOut: Record<string, unknown>;
  try {
    forgetOut = await runMemoryWrite(() => submitForgetMutation({
      engine, config, remote: false, dryRun: false, sourceId: p.source_id, writeWaitMs,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    } as never, 'forget', { id: p.b_ref, request_id: reviewRequestId(id, attempt), semantic_review: false,
      reason: `paraphrase of withdrawn fact #${p.a_ref} (review r${id})` }));
  } catch (err) {
    const receipt = pendingReceiptOf(err);
    if (receipt) {
      if ((await withdrawCommitState(engine, p)).state === 'accepted') return finish('accepted');
      return pendingReviewAcceptResult(ref, receipt, (err as { fix?: { argv?: readonly string[] } }).fix);
    }
    throw err;
  }
  if (forgetOut?.expired === false && (await withdrawCommitState(engine, p)).state !== 'accepted') {
    const afterStale = await staleReason(engine, p);
    if (afterStale) return finish('stale', afterStale);
  }
  return finish('accepted');
}

export async function rejectReviewProposal(engine: BrainEngine, id: number): Promise<ReviewActionResult> {
  const ref = `r${id}`;
  const p = await getReviewProposal(engine, id);
  if (!p) return { id: ref, action: 'reject', status: 'not_found' };
  if (!(await transitionReviewProposal(engine, id, 'pending', 'rejected'))) return { id: ref, action: 'reject', status: 'refused', reason: `proposal is ${p.status}` };
  return { id: ref, action: 'reject', status: 'rejected' };
}

export async function undoReviewProposal(engine: BrainEngine, id: number): Promise<ReviewActionResult> {
  const ref = `r${id}`;
  const p = await getReviewProposal(engine, id);
  if (!p) return { id: ref, action: 'undo', status: 'not_found' };
  if (p.kind === 'withdraw') {
    return { id: ref, action: 'undo', status: 'refused', reason: 'withdrawal_is_durable',
      fix: 'The withdrawal ledger is durable by design. To state the claim again, remember a corrected wording with new provenance (gbrain remember "<corrected claim>" --provenance "<source>").' };
  }
  return { id: ref, action: 'undo', status: 'refused', reason: 'undo_unsupported', fix: 'Duplicate verdicts have no undo here; reverse the merge or link with the subsystem that applied it.' };
}
