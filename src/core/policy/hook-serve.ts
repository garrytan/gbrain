/**
 * The serve side of the harness policy hook (GST-4183 3c-B; three-features plan PR 3 items 7 and 9; R2-E, R2-P, R2-R,
 * R2-S). gbrain serve holds the database, so it answers the hook authoritatively: the owner-approved tool map, both
 * scopes' policies, the budgets from the action ledger and the enforcement mode, all read now, never from a file.
 *
 * pre: outside enforced mode, or for a call the map does not name, no opinion. A cap the amount would pass refuses
 * policy_budget_exhausted; a deny refuses policy_denied; an answer that needs the owner's approval asks (policy_ask).
 * Only an allow that needs no approval gets no opinion, and for a spend with an amount the hook is the one reservation
 * owner for that tool call (R2-R): it holds the amount with request_id hook:<tool_use_id>, marked dispatched, before
 * answering. Without a tool_use_id nothing could settle the hold, so it is held undispatched and ages out on time.
 *
 * post (R2-P): the call ran (or failed). The reservation for that tool_use_id is settled done or failed; a call that
 * held nothing is recorded as an estimated done action, so the ledger holds each outside action exactly once. When the
 * agent already logged it with log_action tool_use_id, the hook's record was cancelled then and post leaves it alone.
 */
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { OperationContext } from '../ops/contract.ts';
import { OperationError } from '../ops/contract.ts';
import type { PolicyHookRequest, PolicyHookResponse } from '../context/policy-hook-ipc.ts';
import { policyHookRequestProblem } from '../context/policy-hook-ipc.ts';
import { getLedgerAction, ledgerReader, logAction, policyReserve, usageLookup } from '../ledger/store.ts';
import { budgetExhausted, checkPolicy } from './check.ts';
import { readEnforcement } from './enforcement.ts';
import { matchToolCall, readToolMap, type MappedCall } from './tool-map.ts';
import { describeEffect } from './approvals.ts';

/** The request_id the hook's own ledger write for one tool call carries; log_action tool_use_id finds it by this. */
export const hookRequestId = (toolUseId: string): string => 'hook:' + toolUseId;

function trustedCtx(engine: BrainEngine, config: GBrainConfig | null): OperationContext {
  return { engine, config: config ?? {}, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
}

const answer = (decision: 'none' | 'ask' | 'deny', extra: Omit<PolicyHookResponse, 'ok' | 'protocol' | 'decision'> = {}): PolicyHookResponse => ({ ok: true, protocol: 2, decision, ...extra });

function summaryOf(req: PolicyHookRequest, m: MappedCall): string {
  return (req.tool + ': ' + describeEffect(m.effect) + ' (' + req.harness + ' hook)').slice(0, 200);
}

export async function policyHookOnServe(engine: BrainEngine, config: GBrainConfig | null, req: PolicyHookRequest, now = new Date()): Promise<PolicyHookResponse> {
  const problem = policyHookRequestProblem(req);
  if (problem) return { ok: false, protocol: 2, error: problem };
  const enforcement = await readEnforcement(engine);
  if (enforcement.mode !== 'enforced') return answer('none');
  const m = matchToolCall((await readToolMap(engine)).entries, req.tool, req.input);
  if (!m) return answer('none');
  const ctx = trustedCtx(engine, config);
  return req.phase === 'pre' ? preTool(ctx, req, m, enforcement, now) : postTool(ctx, req, m, now);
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
  if (a.requires_approval || a.decision !== 'allow') return asks(a.reason);
  if (verb !== 'spend' || !m.effect.amount) return answer('none', { verb });
  try {
    const held = await policyReserve(ctx, { verb, amount: m.effect.amount, ...(m.effect.merchant ? { merchant: m.effect.merchant } : {}), summary: summaryOf(req, m), harness: req.harness,
      ...(req.tool_use_id ? { request_id: hookRequestId(req.tool_use_id), dispatch: true } : {}) }, now);
    if (held.decision === 'deny') return denied();
    if (held.requires_approval || held.decision !== 'allow') return asks(held.reason);
    return answer('none', { verb, ...(held.reservation ? { action_id: held.reservation.action_id } : {}) });
  } catch (e) {
    const exhausted = e instanceof OperationError && e.code === 'policy_budget_exhausted';
    return exhausted ? answer('deny', { code: 'policy_budget_exhausted', verb, reason: 'policy_budget_exhausted: ' + e.message + ' Fix: wait for the window to reset, or ask the owner to change the budget.' })
      : asks('the budget hold could not be written (' + (e instanceof OperationError ? e.code : 'error') + '), so gbrain does not let it through on its own');
  }
}

async function postTool(ctx: OperationContext, req: PolicyHookRequest, m: MappedCall, now: Date): Promise<PolicyHookResponse> {
  if (!req.tool_use_id) return answer('none', { verb: m.effect.verb });
  const status = req.failed ? 'failed' as const : 'done' as const;
  let prior: Awaited<ReturnType<typeof getLedgerAction>> | null = null;
  try { prior = await getLedgerAction(ctx, { request_id: hookRequestId(req.tool_use_id) }); }
  catch (e) { if (!(e instanceof OperationError && e.code === 'ledger_action_not_found')) throw e; }
  if (prior) {
    if (prior.status !== 'proposed' && prior.status !== 'approved') return answer('none', { verb: m.effect.verb, action_id: prior.action_id });
    const settled = await logAction(ctx, { verb: m.effect.verb, action_id: prior.action_id, status, request_id: 'hook-settle:' + req.tool_use_id }, now);
    return answer('none', { verb: m.effect.verb, action_id: settled.action_id });
  }
  const amount = m.effect.amount;
  const recorded = await logAction(ctx, { verb: m.effect.verb, status, summary: summaryOf(req, m), harness: req.harness, request_id: hookRequestId(req.tool_use_id),
    ...(m.effect.merchant ? { counterparty: m.effect.merchant } : {}),
    ...(amount && status === 'done' ? { spent: amount.amount, currency: amount.currency, estimated: true } : {}) }, now);
  return answer('none', { verb: m.effect.verb, action_id: recorded.action_id });
}
