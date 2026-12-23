/**
 * The serve side of the harness policy hook (GST-4183 3c-B; three-features plan PR 3 items 7 and 9; R2-E, R2-P, R2-R,
 * R2-S). gbrain serve holds the database, so it answers the hook authoritatively: the owner-approved tool map, both
 * scopes' policies, the budgets from the action ledger and the enforcement mode, all read now, never from a file.
 *
 * pre: outside enforced mode, or for a call the map does not name, no opinion. A cap the amount would pass refuses
 * policy_budget_exhausted; a deny refuses policy_denied; an answer that needs the owner's approval asks (policy_ask).
 * Only an allow that needs no approval gets no opinion, and for a spend with an amount the hook is the one reservation
 * owner for that tool call (R2-R): it holds the amount with request_id hook:<tool_use_id> before answering. The hold is
 * not marked dispatched: the harness can still decline or fail the call, and then no post arrives, so a hold nothing
 * settles ages out after HOLD_TTL_MS instead of counting forever.
 *
 * An asked spend is held too, for ASK_HOLD_MS (the harness prompt's window), so calls made while the user decides
 * cannot pass the cap; a post after it lapsed records the spend late. Codex cannot ask (its ask is a deny), so for Codex
 * the ask carries a one-time approval request bound to the verb, the extracted effect, a digest of the tool input and the
 * harness session (R2-A): after the owner runs gbrain policy approve <id>, the same call retried once gets no opinion
 * (the approval is claimed under the reservation lock), and a second retry asks again. Without serve there is no
 * approval to claim, so Codex stays denied.
 *
 * post (R2-P): the call ran (or failed). The reservation for that tool_use_id is settled done or failed whatever the mode
 * and map say now, since they may have changed after pre; otherwise, for a mapped call in enforced mode, a call that
 * held nothing is recorded as an estimated done action, so the ledger holds each outside action exactly once. When the
 * agent already logged it with log_action tool_use_id, the hook's record was cancelled then and post leaves it alone.
 */
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { OperationContext } from '../ops/contract.ts';
import { OperationError } from '../ops/contract.ts';
import type { PolicyHookRequest, PolicyHookResponse } from '../context/policy-hook-ipc.ts';
import { policyHookRequestProblem } from '../context/policy-hook-ipc.ts';
import { getLedgerAction, ledgerReader, logAction, policyReserve, usageLookup, withHookWrite, withReservationLock } from '../ledger/store.ts';
import { readBrainRef } from '../brain-ref.ts';
import { budgetExhausted, checkPolicy } from './check.ts';
import { readEnforcement, UNKNOWN_BRAIN } from './enforcement.ts';
import { matchToolCall, readToolMap, type MappedCall } from './tool-map.ts';
import { APPROVAL_VALID_MS, claimApproval, createApprovalRequest, describeEffect, findApprovedRequest, paramsDigest, releaseClaim, type ApprovalBinding } from './approvals.ts';
import { DRAFT_ONLY_DOCS_ANCHOR, evaluateDraftOnlySendNarrow } from './draft-only-narrow.ts';

/** How long an asked spend stays held while the harness prompt waits for the user. */
export const ASK_HOLD_MS = 15 * 60 * 1000;

/** The request_id the hook's own ledger write for one tool call carries; log_action tool_use_id finds it by this. */
export const hookRequestId = (toolUseId: string): string => 'hook:' + toolUseId;

function trustedCtx(engine: BrainEngine, config: GBrainConfig | null, sourceId = 'default'): OperationContext {
  return { engine, config: config ?? {}, remote: false, dryRun: false, sourceId, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
}

const answer = (decision: 'none' | 'ask' | 'deny', extra: Omit<PolicyHookResponse, 'ok' | 'protocol' | 'decision'> = {}): PolicyHookResponse => ({ ok: true, protocol: 2, decision, ...extra });

function summaryOf(req: PolicyHookRequest, m: MappedCall): string {
  return (req.tool + ': ' + describeEffect(m.effect) + ' (' + req.harness + ' hook)').slice(0, 200);
}

export async function policyHookOnServe(engine: BrainEngine, config: GBrainConfig | null, req: PolicyHookRequest, now = new Date(), sourceId = 'default'): Promise<PolicyHookResponse> {
  const res = await withHookWrite(() => answerHook(engine, config, req, now, sourceId));
  return res.ok && req.brain !== undefined ? { ...res, brain: req.brain } : res;
}

async function answerHook(engine: BrainEngine, config: GBrainConfig | null, req: PolicyHookRequest, now: Date, sourceId: string): Promise<PolicyHookResponse> {
  const problem = policyHookRequestProblem(req);
  if (problem) return { ok: false, protocol: 2, error: problem };
  // A hook the owner enforced for one brain never takes another brain's word that nothing covers the call.
  if (req.brain !== undefined && req.brain !== (await readBrainRef(engine) ?? UNKNOWN_BRAIN)) return { ok: false, protocol: 2, error: 'wrong_brain' };
  if (req.phase === 'post' && req.tool_use_id) {
    const settled = await settleHookHold(trustedCtx(engine, config, sourceId), req.tool_use_id, !!req.failed, now);
    if (settled) return settled;
  }
  const enforcement = await readEnforcement(engine);
  if (enforcement.mode !== 'enforced') return answer('none');
  const m = matchToolCall((await readToolMap(engine)).entries, req.tool, req.input, req.truncated === true);
  if (!m) return answer('none');
  const ctx = trustedCtx(engine, config, sourceId);
  return req.phase === 'pre' ? preTool(ctx, req, m, enforcement, now) : postTool(ctx, req, m, now);
}

/**
 * gbrain policy test: what the pre hook would answer for this call now, read-only (no hold, no approval request). null
 * when the call is unmapped or nothing is enforced, which the hook answers with no opinion.
 */
export async function previewPreTool(engine: BrainEngine, req: Pick<PolicyHookRequest, 'harness' | 'tool' | 'input' | 'session_scope'>, now = new Date(), sourceId = 'default'): Promise<{ mapped: MappedCall | null; enforced: boolean; answer: PolicyHookResponse }> {
  const enforcement = await readEnforcement(engine);
  const mapped = matchToolCall((await readToolMap(engine)).entries, req.tool, req.input);
  if (!mapped || enforcement.mode !== 'enforced') return { mapped, enforced: enforcement.mode === 'enforced', answer: answer('none') };
  const verb = mapped.effect.verb;
  const a = await checkPolicy(engine, mapped.effect, ['owner', 'company'], { usage: usageLookup(engine, ledgerReader(false), now), enforcement, now });
  const what = describeEffect(mapped.effect);
  let result = a.exhausted ? answer('deny', { code: 'policy_budget_exhausted', verb, reason: 'policy_budget_exhausted: ' + budgetExhausted(req.tool, a.exhausted).message })
    : a.decision === 'deny' ? answer('deny', { code: 'policy_denied', verb, reason: 'policy_denied: the ' + a.scope + ' agent policy denies ' + what + ' (rule ' + (a.rule_id ?? 'none') + ', revision ' + (a.policy_revision ?? 'none') + ').' })
    : a.requires_approval || a.decision !== 'allow' ? answer('ask', { code: 'policy_ask', verb, reason: 'policy_ask: ' + a.reason + ' (' + what + ')' + (req.harness === 'codex' ? '; Codex blocks it with a one-time approval request the owner can approve, then the same call retried once runs' : '') + '.' })
    : answer('none', { verb, ...(verb === 'spend' && mapped.effect.amount ? { reason: 'allowed; the hook holds ' + what + ' until the post hook settles it' } : {}) });
  if (result.decision !== 'deny') {
    const narrow = await evaluateDraftOnlySendNarrow(engine, sourceId, { kind: 'policy_hook', protocol: 2, secret: '', phase: 'pre', ...req }, mapped, { now });
    if (narrow.narrowed) {
      result = answer(narrow.decision, {
        code: narrow.code,
        verb,
        side_effects: 'none',
        docs: narrow.docs,
        reason: narrow.code + ': ' + narrow.reason + ' (' + what + '). Docs: ' + narrow.docs + '. side_effects: none.',
      });
    }
  }
  return { mapped, enforced: true, answer: result };
}

async function preTool(ctx: OperationContext, req: PolicyHookRequest, m: MappedCall, enforcement: Awaited<ReturnType<typeof readEnforcement>>, now: Date): Promise<PolicyHookResponse> {
  const verb = m.effect.verb;
  const a = await checkPolicy(ctx.engine, m.effect, ['owner', 'company'], { usage: usageLookup(ctx.engine, ledgerReader(false), now), enforcement, now });
  const refused = (e: { exhausted?: NonNullable<typeof a.exhausted> }) => e.exhausted
    ? answer('deny', { code: 'policy_budget_exhausted', verb, reason: 'policy_budget_exhausted: ' + budgetExhausted(req.tool, e.exhausted).message + ' Fix: wait for the window to reset, or ask the owner to change the budget.' }) : null;
  const denied = () => answer('deny', { code: 'policy_denied', verb,
    reason: 'policy_denied: the ' + a.scope + ' agent policy denies ' + describeEffect(m.effect) + ' (rule ' + (a.rule_id ?? 'none') + ', revision ' + (a.policy_revision ?? 'none') + '). Fix: only the owner can change the rule, with gbrain policy in their own terminal.' });
  const asks = (why: string) => answer('ask', { code: 'policy_ask', verb,
    reason: 'policy_ask: ' + why + ' (' + describeEffect(m.effect) + '). Fix: ask the user; the owner can change the rule with gbrain policy in their own terminal.' });
  const first = refused(a);
  if (first) return first;
  if (a.decision === 'deny') return denied();
  if (verb === 'spend' && req.truncated && !m.effect.amount) return asks('the tool input was too large to read the amount from, so no budget can count it');
  const narrow = await evaluateDraftOnlySendNarrow(ctx.engine, ctx.sourceId, req, m, { now });
  if (narrow.narrowed && narrow.decision === 'deny') {
    return answer('deny', {
      code: 'policy_denied',
      verb,
      side_effects: 'none',
      docs: narrow.docs,
      reason: 'policy_denied: ' + narrow.reason + ' (' + describeEffect(m.effect)
        + '). Fix: only the owner can update or withdraw the scoped correction in their own terminal. Docs: '
        + narrow.docs + '. side_effects: none.',
    });
  }
  if (m.ambiguous) return asks('the tool input was too large to tell which tool-map entry it matches');
  const effectiveReason = narrow.narrowed ? narrow.reason : a.reason;
  const asked = a.requires_approval || a.decision !== 'allow' || narrow.narrowed;
  if (asked && req.harness === 'codex' && (req.truncated || (narrow.narrowed && narrow.disposition === 'truncated_input_fail_closed'))) return answer('ask', {
    code: 'policy_ask',
    verb,
    ...(narrow.narrowed ? { side_effects: 'none' as const, docs: DRAFT_ONLY_DOCS_ANCHOR } : {}),
    reason: 'policy_ask: ' + effectiveReason + ' (' + describeEffect(m.effect)
      + '). The tool input was too large to bind a one-time approval to, so Codex cannot run this call through gbrain. Fix: ask the user to run it, or change the rule with gbrain policy in their own terminal.'
      + (narrow.narrowed ? ' Docs: ' + DRAFT_ONLY_DOCS_ANCHOR + '. side_effects: none.' : ''),
  });
  if (narrow.narrowed && narrow.disposition === 'degraded_fail_closed') {
    return answer('ask', {
      code: 'policy_ask',
      verb,
      side_effects: 'none',
      docs: narrow.docs,
      reason: 'policy_ask: ' + narrow.reason + ' (' + describeEffect(m.effect)
        + '). Fix: verify local brain availability and retry once healthy. Docs: ' + narrow.docs + '. side_effects: none.',
    });
  }
  let claim: { id: string; claimed_at: string } | null = null;
  if (asked && req.harness === 'codex') {
    const approval = await codexApproval(ctx, req, m, now);
    if (approval.state === 'pending') return answer('ask', {
      code: 'policy_ask',
      verb,
      ...(narrow.narrowed ? { action_id: approval.id, side_effects: 'none' as const, docs: DRAFT_ONLY_DOCS_ANCHOR } : {}),
      reason: 'policy_ask: ' + effectiveReason + ' (' + describeEffect(m.effect) + '). Approval request: ' + approval.id
        + '. Fix: ask the owner to run gbrain policy approve ' + approval.id + ' in their own terminal; then retry the same call once, within ' + (APPROVAL_VALID_MS / 60_000) + ' minutes.'
        + (narrow.narrowed ? ' Docs: ' + DRAFT_ONLY_DOCS_ANCHOR + '. side_effects: none.' : ''),
    });
    claim = { id: approval.id, claimed_at: approval.claimed_at };
  }
  // A claimed approval the budget then refuses is given back, so the owner's one approval is not spent on a call that never ran.
  // silent-read-ok: a claim that cannot be given back stays spent, which only asks the owner again (never lets a call through)
  const giveBack = async () => { if (claim) await releaseClaim(ctx.engine, claim.id, claim.claimed_at).catch(() => false); };
  const approved = asked && req.harness === 'codex';
  if (verb !== 'spend' || !m.effect.amount) {
    if (asked && !approved) {
      return narrow.narrowed
        ? answer('ask', {
            code: 'policy_ask',
            verb,
            side_effects: 'none',
            docs: narrow.docs,
            reason: 'policy_ask: ' + narrow.reason + ' (' + describeEffect(m.effect)
              + '). Fix: show the draft and ask the owner before sending. Docs: ' + narrow.docs + '. side_effects: none.',
          })
        : asks(a.reason);
    }
    return answer('none', { verb });
  }
  try {
    const held = await policyReserve(ctx, { verb, amount: m.effect.amount, ...(m.effect.merchant ? { merchant: m.effect.merchant } : {}), summary: summaryOf(req, m), harness: req.harness,
      ...(req.tool_use_id ? { request_id: hookRequestId(req.tool_use_id) } : {}), ...(asked && !approved ? { hold_ms: ASK_HOLD_MS } : {}) }, now);
    if (held.decision === 'deny') { await giveBack(); return denied(); }
    const action = held.reservation ? { action_id: held.reservation.action_id } : {};
    // An asked spend is held while the harness asks the user; the post settles it, or the hold lapses.
    if (asked && !approved) return answer('ask', { code: 'policy_ask', verb, ...action, reason: 'policy_ask: ' + a.reason + ' (' + describeEffect(m.effect) + '). Fix: ask the user; the owner can change the rule with gbrain policy in their own terminal.' });
    if (!approved && (held.requires_approval || held.decision !== 'allow')) return asks(held.reason);
    return answer('none', { verb, ...action });
  } catch (e) {
    await giveBack();
    const exhausted = e instanceof OperationError && e.code === 'policy_budget_exhausted';
    return exhausted ? answer('deny', { code: 'policy_budget_exhausted', verb, reason: 'policy_budget_exhausted: ' + e.message + ' Fix: wait for the window to reset, or ask the owner to change the budget.' })
      : asks('the budget hold could not be written (' + (e instanceof OperationError ? e.code : 'error') + '), so gbrain does not let it through on its own');
  }
}

/**
 * R2-A, Codex only: claim an approval the owner gave for exactly this call (verb, effect, input digest, harness session),
 * once, under the reservation lock; otherwise the open request for it, made if there is none.
 */
async function codexApproval(ctx: OperationContext, req: PolicyHookRequest, m: MappedCall, now: Date): Promise<{ state: 'claimed'; id: string; claimed_at: string } | { state: 'pending'; id: string }> {
  const binding: ApprovalBinding = { brain: await readBrainRef(ctx.engine), op: 'hook:' + req.tool, principal: 'harness:' + req.harness + '|' + (req.session ?? 'no-session'),
    effect: m.effect, params_digest: paramsDigest({ input: req.input ?? {} }), request_id: null };
  return withReservationLock(ctx.engine, async () => {
    const ready = await findApprovedRequest(ctx.engine, binding, now);
    if (ready) {
      const claimed = await claimApproval(ctx.engine, ready.id, binding, now);
      return { state: 'claimed' as const, id: ready.id, claimed_at: claimed.claimed_at ?? now.toISOString() };
    }
    return { state: 'pending' as const, id: (await createApprovalRequest(ctx.engine, binding, now)).id };
  });
}

async function settleHookHold(ctx: OperationContext, toolUseId: string, failed: boolean, now: Date): Promise<PolicyHookResponse | null> {
  let prior: Awaited<ReturnType<typeof getLedgerAction>> | null = null;
  try { prior = await getLedgerAction(ctx, { request_id: hookRequestId(toolUseId) }); }
  catch (e) { if (!(e instanceof OperationError && e.code === 'ledger_action_not_found')) throw e; }
  if (!prior) return null;
  if (prior.status !== 'proposed' && prior.status !== 'approved') return answer('none', { verb: prior.verb, action_id: prior.action_id });
  // A post that comes after the hold expired (a prompt approved the next day) still records the call: the expired hold
  // cannot be settled, so it is cancelled and the spend is logged on its own.
  if (!failed && prior.hold && !prior.hold.dispatched_at && Date.parse(prior.hold.expires_at) <= now.getTime()) {
    // The late record first (idempotent by its request_id; the expired hold already counts toward nothing), so a failure
    // between the two writes leaves a hold a retry still finds and settles, never a cancelled one with no spend.
    const late = await logAction(ctx, { verb: prior.verb, status: 'done', summary: prior.summary, request_id: 'hook-late:' + toolUseId, ...(prior.harness ? { harness: prior.harness } : {}),
      ...(prior.counterparty ? { counterparty: prior.counterparty } : {}), spent: prior.hold.amount, currency: prior.hold.currency, estimated: true }, now);
    await logAction(ctx, { verb: prior.verb, action_id: prior.action_id, status: 'cancelled', request_id: 'hook-settle:' + toolUseId }, now);
    return answer('none', { verb: prior.verb, action_id: late.action_id });
  }
  const settled = await logAction(ctx, { verb: prior.verb, action_id: prior.action_id, status: failed ? 'failed' : 'done', request_id: 'hook-settle:' + toolUseId }, now);
  return answer('none', { verb: prior.verb, action_id: settled.action_id });
}

async function postTool(ctx: OperationContext, req: PolicyHookRequest, m: MappedCall, now: Date): Promise<PolicyHookResponse> {
  if (!req.tool_use_id) return answer('none', { verb: m.effect.verb });
  const status = req.failed ? 'failed' as const : 'done' as const;
  const amount = m.effect.amount;
  const recorded = await logAction(ctx, { verb: m.effect.verb, status, summary: summaryOf(req, m), harness: req.harness, request_id: hookRequestId(req.tool_use_id),
    ...(m.effect.merchant ? { counterparty: m.effect.merchant } : {}),
    ...(amount && status === 'done' ? { spent: amount.amount, currency: amount.currency, estimated: true } : {}) }, now);
  return answer('none', { verb: m.effect.verb, action_id: recorded.action_id });
}
