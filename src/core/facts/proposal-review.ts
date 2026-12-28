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

type WithdrawCommitState = 'accepted' | 'in_flight' | 'failed' | 'none';

const ATTEMPT_BATCH = 16;
const MAX_ATTEMPTS = 1024;

/** Inspect whether this review proposal's withdrawal already committed, is in flight, or failed terminally across deterministic local_cli forget request_id batches. */
async function withdrawCommitState(
  engine: BrainEngine,
  p: ReviewProposalRow,
): Promise<{ state: WithdrawCommitState; attempt: number; inFlightRowId?: string }> {
  const spentSlots = new Set<number>();
  let inFlightAttempt: number | null = null;
  let inFlightRowId: string | undefined;
  for (let base = 0; base < MAX_ATTEMPTS; base += ATTEMPT_BATCH) {
    const batchIds = Array.from({ length: ATTEMPT_BATCH }, (_, i) => reviewRequestId(p.id, base + i));
    const slotById = new Map(batchIds.map((rid, i) => [rid, base + i]));
    const rows = await engine.executeRaw<{
      fact_done: boolean;
      row_id: string | null;
      req_id: string | null;
      req_state: string | null;
      req_expired: boolean | null;
    }>(
      `SELECT EXISTS (
          SELECT 1 FROM facts
           WHERE id = $1 AND source_id = $2 AND expired_at IS NOT NULL
             AND strpos(COALESCE(context, ''), $3) > 0
        ) AS fact_done,
        req.id::text AS row_id,
        req.request_id::text AS req_id,
        req.state AS req_state,
        req.expired AS req_expired
       FROM (SELECT 1) AS _probe
       LEFT JOIN LATERAL (
         SELECT id, request_id, state, (outcome->>'expired') = 'true' AS expired
           FROM persistence_requests
          WHERE source_id = $2 AND request_id = ANY($4::uuid[])
            AND operation = 'forget' AND principal_kind = 'local_cli'
            AND ((intent IS NULL AND outcome->>'id' IS NULL AND compacted = true)
                 OR COALESCE(outcome->>'id', intent->>'id') = $5)
          ORDER BY sequence DESC
       ) req ON TRUE`,
      [Number(p.b_ref), p.source_id, `(review r${p.id})`, batchIds, String(p.b_ref)],
    );
    if (rows.some((r) => r.fact_done)) return { state: 'accepted', attempt: 0 };
    for (const r of rows) {
      if (!r.req_id || !r.req_state) continue;
      const slot = slotById.get(r.req_id);
      if (slot === undefined) continue;
      if (r.req_state === 'committed') {
        if (r.req_expired) return { state: 'accepted', attempt: slot };
        spentSlots.add(slot);
      } else if (r.req_state === 'queued' || r.req_state === 'running' || r.req_state === 'recovering' || r.req_state === 'deferred') {
        if (inFlightAttempt === null) {
          inFlightAttempt = slot;
          inFlightRowId = r.row_id ?? undefined;
        }
      } else if (r.req_state === 'failed' || r.req_state === 'conflict' || r.req_state === 'cancelled') {
        spentSlots.add(slot);
      }
    }
    if (inFlightAttempt !== null) return { state: 'in_flight', attempt: inFlightAttempt, inFlightRowId };
    for (let i = base; i < base + ATTEMPT_BATCH; i++) {
      if (!spentSlots.has(i)) return { state: spentSlots.size > 0 ? 'failed' : 'none', attempt: i };
    }
  }
  return { state: 'failed', attempt: MAX_ATTEMPTS };
}

export function pendingReviewAcceptResult(
  id: string,
  receipt: WriteReceipt,
  fix?: { argv?: readonly string[] },
  opts?: { crossPrincipal?: boolean },
): ReviewActionResult {
  const { routing } = cliRenderContext();
  const resume = pinRouting(['gbrain', 'decide', 'proposals', 'accept', id], routing).map(shellQuote).join(' ');
  const guidance = opts?.crossPrincipal
    ? `The withdrawal write is accepted and still committing under another CLI registration (request ${receipt.request_id}). Re-run ${resume} once it commits.`
    : `The withdrawal write is accepted and still committing (request ${receipt.request_id}). Check with ${pollCommand(receipt.request_id, fix, routing)} or re-run ${resume} once it commits.`;
  return {
    id,
    action: 'accept',
    status: 'pending',
    reason: 'write_pending',
    request_id: receipt.request_id,
    write_request: receipt,
    fix: guidance,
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
    try {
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
    } catch {
      continue;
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
  let commitState = await withdrawCommitState(engine, p);
  if (commitState.state === 'accepted') return finish('accepted');
  if (commitState.state !== 'in_flight') {
    const stale = await staleReason(engine, p);
    if (stale) {
      commitState = await withdrawCommitState(engine, p);
      if (commitState.state === 'accepted') return finish('accepted');
      if (commitState.state !== 'in_flight') return finish('stale', stale);
    }
  }
  const { runMemoryWrite } = await import('../persistence/verb-errors.ts');
  const config = loadConfig() ?? ({ engine: engine.kind } as GBrainConfig);
  const opCtx = {
    engine, config, remote: false, dryRun: false, sourceId: p.source_id, writeWaitMs,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never;
  let forgetOut: Record<string, unknown> | undefined;
  let attachedCrossPrincipal = false;
  try {
    if (commitState.state === 'in_flight' && commitState.inFlightRowId) {
      const { getWriteRequestById } = await import('../persistence/journal.ts');
      const { waitForWrite, writeResponse } = await import('../persistence/service.ts');
      const { requestPrincipalForContext } = await import('../persistence/page-mutations.ts');
      let existing = await getWriteRequestById(engine, commitState.inFlightRowId);
      if (!existing) {
        commitState = await withdrawCommitState(engine, p);
        if (commitState.state === 'accepted') return finish('accepted');
        if (commitState.state === 'in_flight' && commitState.inFlightRowId) {
          existing = await getWriteRequestById(engine, commitState.inFlightRowId);
          if (!existing) return { id: ref, action: 'accept', status: 'refused', reason: 'withdrawal request disappeared while in flight' };
        } else {
          const stale = await staleReason(engine, p);
          if (stale) return finish('stale', stale);
        }
      }
      if (existing) {
        const localPrincipal = await requestPrincipalForContext(opCtx).catch(() => null);
        attachedCrossPrincipal = localPrincipal === null || existing.principal_id !== localPrincipal.id;
        forgetOut = await runMemoryWrite(async () => writeResponse(await waitForWrite(engine, existing, config, writeWaitMs)));
      }
    }
    if (forgetOut === undefined) {
      if (commitState.attempt >= MAX_ATTEMPTS) {
        return { id: ref, action: 'accept', status: 'refused', reason: 'exceeded maximum withdrawal retry attempts' };
      }
      const { submitForgetMutation } = await import('../persistence/memory-mutations.ts');
      forgetOut = await runMemoryWrite(() => submitForgetMutation(
        opCtx, 'forget', { id: p.b_ref, request_id: reviewRequestId(id, commitState.attempt), semantic_review: false,
          reason: `paraphrase of withdrawn fact #${p.a_ref} (review r${id})` },
      ));
    }
  } catch (err) {
    const receipt = pendingReceiptOf(err);
    if (receipt) {
      if ((await withdrawCommitState(engine, p)).state === 'accepted') return finish('accepted');
      return pendingReviewAcceptResult(ref, receipt, (err as { fix?: { argv?: readonly string[] } }).fix, { crossPrincipal: attachedCrossPrincipal });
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

/** The `gbrain remember` a refused undo suggests: on the brain this ran on, and private, because remember's default can share a private fact. */
export const rememberPrivately = (args = ''): string => `${pinRouting(['gbrain', 'remember'], { brain: cliRenderContext().routing?.brain }).map(shellQuote).join(' ')}${args} --visibility private`;
export const SHARED_IF_READABLE = 'Use --visibility world instead only if everyone who can read that source may see it.';

export async function undoReviewProposal(engine: BrainEngine, id: number): Promise<ReviewActionResult> {
  const ref = `r${id}`;
  const p = await getReviewProposal(engine, id);
  if (!p) return { id: ref, action: 'undo', status: 'not_found' };
  if (p.kind === 'withdraw') {
    return { id: ref, action: 'undo', status: 'refused', reason: 'withdrawal_is_durable',
      fix: `The withdrawal ledger is durable by design. To state the claim again, remember a corrected wording with new provenance (${rememberPrivately(' "<corrected claim>" --provenance "<source>"')}). ${SHARED_IF_READABLE}` };
  }
  return { id: ref, action: 'undo', status: 'refused', reason: 'undo_unsupported', fix: 'Duplicate verdicts have no undo here; reverse the merge or link with the subsystem that applied it.' };
}
