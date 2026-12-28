/**
 * The narrowing_only comparator (decision J, R2-C): may a preset be applied without the owner's typed code? Only when,
 * for every possible policy_check query, the new rules answer the same or stricter than the served ones (decision and
 * requires_approval through the decision table). Pure: rules in, boolean out. It reads no config and writes nothing,
 * so it can never change the enforcement mode, the tool map or host mode; the apply path that uses it writes only the
 * rules approval (authority.ts refuses a narrowing_only proof for every other reserved key).
 *
 * Soundness: evaluatePolicy is piecewise constant in each query field. The grid below covers every value class: each
 * verb, no merchant, every merchant either side names and one neither names, no recipient and every recipient class,
 * no amount, an amount in a currency no rule names, and per currency 0, every limit, every midpoint and one above the
 * largest. A day, week or month budget depends on ledger state the grid cannot cover, so a rule set with one is never
 * narrowing (the owner's code is needed). A grid past MAX_QUERIES is refused the same way.
 */
import { AGENT_VERBS, RECIPIENT_CLASSES, type AgentVerb, type RecipientClass } from '../agent-verbs.ts';
import type { EnforcementMode } from './enforcement.ts';
import { evaluatePolicy, type PolicyQuery } from './evaluate.ts';
import type { PolicyLimit, PolicyRule } from './fence.ts';
import { requiresApproval, strictness } from './table.ts';

const MAX_QUERIES = 200_000;
export const OTHER_MERCHANT = 'merchant-no-rule-names';
const OTHER_CURRENCY = 'ZZZ';

/** How strict `rules` answer one query; null rules is no policy at all, read as enforced mode answers it: a preset stays in force when the owner turns that mode on. */
export function answerStrictness(rules: readonly PolicyRule[] | null, q: PolicyQuery, mode: EnforcementMode): number {
  if (!rules) return strictness('none', requiresApproval({ decision: 'none', verb: q.verb, mode: 'enforced' }));
  const verdict = evaluatePolicy(rules, q);
  const rule = verdict.rule_id ? rules.find(r => r.id === verdict.rule_id) : null;
  return strictness(verdict.decision, requiresApproval({ decision: verdict.decision, verb: q.verb, mode, rule }));
}

export function amountGrid(rules: readonly PolicyRule[]): (PolicyLimit | undefined)[] {
  const byCurrency = new Map<string, number[]>();
  for (const r of rules) if (r.limit) byCurrency.set(r.limit.currency, [...(byCurrency.get(r.limit.currency) ?? []), r.limit.amount]);
  const grid: (PolicyLimit | undefined)[] = [undefined];
  if (byCurrency.size) grid.push({ amount: 1, currency: OTHER_CURRENCY });
  for (const [currency, limits] of byCurrency) {
    const points = [...new Set([0, ...limits])].sort((a, b) => a - b);
    const amounts = [...points, ...points.slice(1).map((p, i) => (p + points[i]!) / 2), points[points.length - 1]! + 1];
    grid.push(...amounts.map(amount => ({ amount, currency })));
  }
  return grid;
}

/** The query grid both rule sets are compared on, or null when it would pass MAX_QUERIES. */
export function narrowingGrid(rules: readonly PolicyRule[]): PolicyQuery[] | null {
  const merchants: (string | undefined)[] = [undefined, OTHER_MERCHANT, ...new Set(rules.flatMap(r => r.merchant ? [r.merchant.toLowerCase()] : []))];
  const recipients: (RecipientClass | undefined)[] = [undefined, ...RECIPIENT_CLASSES];
  const amounts = amountGrid(rules);
  if (AGENT_VERBS.length * merchants.length * recipients.length * amounts.length > MAX_QUERIES) return null;
  const grid: PolicyQuery[] = [];
  for (const verb of AGENT_VERBS as readonly AgentVerb[]) for (const merchant of merchants) for (const to of recipients) for (const amount of amounts) {
    grid.push({ verb, ...(merchant ? { merchant } : {}), ...(to ? { to } : {}), ...(amount ? { amount } : {}) });
  }
  return grid;
}

const budgeted = (r: PolicyRule) => r.window !== undefined && r.window !== 'per_action';

/** True when `after` answers every query the same or stricter than `before` (null: no policy). */
export function isNarrowing(before: readonly PolicyRule[] | null, after: readonly PolicyRule[], mode: EnforcementMode): boolean {
  if ([...(before ?? []), ...after].some(budgeted)) return false;
  const grid = narrowingGrid([...(before ?? []), ...after]);
  if (!grid) return false;
  return grid.every(q => answerStrictness(after, q, mode) >= answerStrictness(before, q, mode));
}
