/**
 * The decision table (three-features plan PR 3, item 3): one place that turns a policy decision into requires_approval.
 * Pure: the decision, the verb, the enforcement mode and the matched rule's approval column are the only inputs, so a
 * caller's own assertion (an "approved" flag, a claimed user) never enters it.
 *
 * | decision | requires_approval |
 * |---|---|
 * | ask | always |
 * | allow | for money and account verbs (APPROVAL_VERBS), unless the owner's allow rule says approval none |
 * | deny | for money and account verbs (nothing runs either way) |
 * | none (no policy) | for NO_POLICY_ASK_VERBS (decision I); in host mode only APPROVAL_VERBS, because the host decides |
 */
import type { AgentVerb } from '../agent-verbs.ts';
import type { EnforcementMode } from './enforcement.ts';
import type { PolicyRule } from './fence.ts';

/** Verbs that touch money or accounts: the agent asks the user first unless an owner rule says approval none. */
export const APPROVAL_VERBS: readonly AgentVerb[] = ['spend', 'cancel', 'sign_up', 'dispute'];
/** Decision I: with no policy set, an outside send, publish or delete asks first too (not in host mode). */
export const NO_POLICY_ASK_VERBS: readonly AgentVerb[] = ['send', 'publish', 'delete', ...APPROVAL_VERBS];

export type TableDecision = 'allow' | 'ask' | 'deny' | 'none';

export interface TableRow { decision: TableDecision; verb: AgentVerb; mode: EnforcementMode; rule?: Pick<PolicyRule, 'approval'> | null }

export function requiresApproval(row: TableRow): boolean {
  switch (row.decision) {
    case 'ask': return true;
    case 'allow': return APPROVAL_VERBS.includes(row.verb) && row.rule?.approval !== 'none';
    case 'deny': return APPROVAL_VERBS.includes(row.verb);
    case 'none': return (row.mode === 'host' ? APPROVAL_VERBS : NO_POLICY_ASK_VERBS).includes(row.verb);
  }
}

/** How strict one answer is: deny, then ask, then an allow (or no opinion) that still asks first, then one that does not. */
export function strictness(decision: TableDecision, approval: boolean): number {
  if (decision === 'deny') return 3;
  if (decision === 'ask') return 2;
  return approval ? 1 : 0;
}
