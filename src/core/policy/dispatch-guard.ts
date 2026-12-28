/**
 * Enforcement at dispatch (three-features plan PR 3, item 8; R2-R, R2-S, R2-T). Every finalized operation that carries a
 * policy verb runs this before its handler when an agent calls it, through MCP, HTTP or a subagent tool, or through the
 * local CLI from a process carrying an agent marker (the same rule that keeps an agent from approving a policy change),
 * and the owner set enforcement to enforced. Advisory and host modes, dry runs, the owner's own terminal and a call
 * whose parameters derive no effect pass untouched.
 *
 * Under the action ledger's reservation lock, the one place budgets are held (policy_reserve is the only writer of a
 * hold; dispatch holds nothing, so a spend is never reserved twice): a day, week or month cap the amount would pass
 * refuses policy_budget_exhausted before anything else, whatever a fallback rule allows; a deny refuses policy_denied;
 * an answer that requires approval refuses policy_approval_required with a pending request the owner approves, unless
 * the call carries an approval_id the owner approved for exactly this call, which is claimed here, once.
 */
import type { OperationContext } from '../ops/contract.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import type { Action } from '../agent-output.ts';
import { readBrainRef } from '../brain-ref.ts';
import { actorFor, ledgerReader, usageLookup, withReservationLock } from '../ledger/store.ts';
import { budgetExhausted, callerScopes, checkPolicy, type PolicyCheckAnswer } from './check.ts';
import { readEnforcement } from './enforcement.ts';
import { POLICY_EFFECTS } from './effects.ts';
import type { PolicyQuery } from './evaluate.ts';
import { APPROVAL_VALID_MS, claimApproval, createApprovalRequest, describeEffect, paramsDigest, type ApprovalBinding, type ApprovalRecord } from './approvals.ts';

const SHOW: Action = { argv: ['gbrain', 'policy', 'show'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Shows the policy agents are served, read-only.' };

function policyDenied(op: string, effect: PolicyQuery, a: PolicyCheckAnswer): OperationError {
  return opError('policy_denied', `The user's agent policy denies ${describeEffect(effect)} (rule ${a.rule_id ?? 'none'}, ${a.scope} policy revision ${a.policy_revision ?? 'none'}), so ${op} did not run.`,
    'Do not retry. Tell the user the policy refused it; only the owner can change the rule, with gbrain policy in their own terminal.',
    { detail: `rule_id=${a.rule_id ?? ''}; policy_revision=${a.policy_revision ?? ''}`, retryable: false,
      fix: { ...SHOW, user_message: `Your agent policy refused ${describeEffect(effect)} (rule ${a.rule_id}). To allow it, run gbrain policy allow ${effect.verb} in your own terminal; gbrain policy show lists the rules.` } });
}

function approvalRequired(op: string, r: ApprovalRecord, a: PolicyCheckAnswer): OperationError {
  return opError('policy_approval_required', `The user's agent policy needs the owner's approval for ${describeEffect(r.effect)} (${a.decision === 'none' ? 'no policy is set' : `rule ${a.rule_id ?? 'none'}`}), so ${op} did not run. Approval request: ${r.id}.`,
    `Ask the user to approve it, then retry the same call with approval_id ${r.id} (CLI: --approval-id ${r.id}) within ${APPROVAL_VALID_MS / 60_000} minutes of their approval. Do not retry before they approve, and never replay it on your own. To make a retry after a lost response safe, give the approved call a request_id of your own (CLI: --request-id followed by a UUID you choose) and repeat it: the same request_id is answered without a second effect, any other is refused as a second use.`,
    { detail: `approval_id=${r.id}; rule_id=${a.rule_id ?? ''}; policy_revision=${a.policy_revision ?? ''}`, retryable: false,
      fix: { argv: ['gbrain', 'policy', 'approve', r.id], consent: [], actor: 'user', requires_exclusive: false,
        why: `Only the owner approves an action: in their own terminal, or in the owner session (POST /admin/api/policy/approve). The approval covers this exact call once, for ${APPROVAL_VALID_MS / 60_000} minutes; then retry with approval_id ${r.id}.`,
        user_message: `Your agent asked to run ${op} (${describeEffect(r.effect)}). To allow it once, run this in your own terminal: gbrain policy approve ${r.id}` } });
}

/** Who executes the call: the stamped actor and the credential, so an approval never carries to another agent or key. */
export function executionPrincipal(ctx: Pick<OperationContext, 'auth' | 'transport'>, remote: boolean): string {
  return `${actorFor(remote)}|${ctx.auth?.clientId ?? ctx.transport ?? (remote ? 'remote' : 'cli')}`;
}

/**
 * Returns the pages a claimed purge approval covers when the caller passed `targets` (the purge's current set), else null:
 * no restriction.
 */
export async function guardPolicyEffect(ctx: OperationContext, op: string, params: Record<string, unknown>, remote: boolean, now = new Date(), targets?: readonly string[],
  onClaim?: (claim: { approval_id: string; claimed_at: string }) => void): Promise<string[] | null> {
  const effect = POLICY_EFFECTS[op]?.effectOf(params, remote);
  if (!effect) return null;
  const enforcement = await readEnforcement(ctx.engine);
  if (enforcement.mode !== 'enforced') return null;
  const binding: ApprovalBinding = { brain: await readBrainRef(ctx.engine), op, principal: executionPrincipal(ctx, remote), effect,
    params_digest: paramsDigest(params), request_id: typeof params.request_id === 'string' ? params.request_id : null, ...(targets ? { targets: [...targets].sort() } : {}) };
  return withReservationLock(ctx.engine, async () => {
    const answer = await checkPolicy(ctx.engine, effect, callerScopes(remote), { usage: usageLookup(ctx.engine, ledgerReader(remote, ctx), now), enforcement, now });
    if (answer.exhausted) throw budgetExhausted(op, answer.exhausted);
    if (answer.decision === 'deny') throw policyDenied(op, effect, answer);
    if (!answer.requires_approval) return null;
    if (typeof params.approval_id === 'string' && params.approval_id) {
      const claim = await claimApproval(ctx.engine, params.approval_id, binding, now);
      if (claim.claimed_at) onClaim?.({ approval_id: params.approval_id, claimed_at: claim.claimed_at });
      return targets ? claim.targets ?? [] : null;
    }
    throw approvalRequired(op, await createApprovalRequest(ctx.engine, binding, now), answer);
  });
}
