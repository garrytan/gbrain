/**
 * What `gbrain policy allow|ask|deny` changes (#13485). A new rule takes the place of the one it restates and of no other
 * rule, and the command says which rule it replaced and which one still answers beside it. Which rules match is decided by
 * what they say (verb, merchant, recipient, limit), never by the id, because an id keeps only a-z and 0-9.
 */
import { createHash } from 'node:crypto';
import { evaluatePolicy, type PolicyQuery, type PolicyVerdict } from './evaluate.ts';
import { formatLimit, type PolicyRule } from './fence.ts';
import { narrowingGrid } from './narrowing.ts';
import { requiresApproval, strictness } from './table.ts';

const merchantOf = (r: PolicyRule): string | undefined => r.merchant?.trim().toLowerCase();
const windowOf = (r: PolicyRule): string => r.window ?? 'per_action';
const sameSubject = (a: PolicyRule, b: PolicyRule): boolean => a.verb === b.verb && merchantOf(a) === merchantOf(b) && a.when === b.when;
const strict = (r: PolicyRule): number => strictness(r.decision, requiresApproval({ decision: r.decision, verb: r.verb, mode: 'advisory', rule: r }));

export function describeRule(r: PolicyRule): string {
  return `${r.decision} ${r.verb}${r.merchant ? ` at ${r.merchant}` : ''}${r.when ? ` to ${r.when}` : ''}${r.limit ? ` up to ${formatLimit(r.limit)}${windowOf(r) === 'per_action' ? '' : ` per ${r.window}`}` : ''}${r.approval === 'none' ? ' without asking each time' : ''} (rule ${r.id})`;
}

/**
 * Whether `rule` says the same thing as `old` with another answer or amount. Both must be about the same verb, merchant
 * and recipient, and both plain or both limits in one currency and window; a limited allow also restates the unlimited
 * allow, which would let every larger amount through. Two amounts stay side by side when each still says something:
 * a small one answered more loosely than a large one, or an ask or deny that reaches further than the new rule.
 */
export function restates(rule: PolicyRule, old: PolicyRule): boolean {
  if (!sameSubject(rule, old)) return false;
  if (!rule.limit) return !old.limit;
  if (!old.limit) return old.decision === 'allow' && rule.decision === 'allow' && strict(rule) >= strict(old);
  if (old.limit.currency !== rule.limit.currency || windowOf(old) !== windowOf(rule)) return false;
  if (old.limit.amount === rule.limit.amount) return true;
  if (old.limit.amount < rule.limit.amount) return strict(old) >= strict(rule);
  return (old.decision === 'allow' || old.decision === rule.decision) && strict(rule) >= strict(old);
}

/** The answer when no budget has been used yet: what the rules themselves say. */
function answer(rules: readonly PolicyRule[], q: PolicyQuery): PolicyVerdict & { strict: number } {
  const verdict = evaluatePolicy(rules, q, new Map(rules.map(r => [r.id, { spent: 0, held: 0 }])));
  const rule = rules.find(r => r.id === verdict.rule_id);
  return { ...verdict, strict: strictness(verdict.decision, requiresApproval({ decision: verdict.decision, verb: q.verb, mode: 'advisory', rule })) };
}

export interface PlacedRule {
  rules: PolicyRule[];
  rule: PolicyRule;
  replaced: PolicyRule[];
  /** False when a stricter rule about the same thing answers first everywhere, so the new rule changes no answer. */
  decides: boolean;
  /** One line per rule that stays and still answers for the same action. */
  notes: string[];
}

/** The rules after `rule` is added. `idNamed`: the owner chose the id, so the rule holding it is replaced as well. */
export function placeRule(current: readonly PolicyRule[], named: PolicyRule, idNamed: boolean): PlacedRule {
  const replaced = current.filter(old => restates(named, old) || (idNamed && old.id === named.id));
  const kept = current.filter(old => !replaced.includes(old));
  let rule = named;
  if (kept.some(old => old.id === rule.id)) {
    const says = JSON.stringify([rule.verb, merchantOf(rule), rule.when, rule.limit, windowOf(rule)]);
    rule = { ...rule, id: `${rule.id.slice(0, 55)}-${createHash('sha256').update(says).digest('hex').slice(0, 8)}` };
  }
  // Of two allows that both cover an amount the first one answers, so a smaller, looser one goes before the larger one.
  const before = current.findIndex(old => replaced.includes(old)
    || (sameSubject(old, rule) && old.decision === 'allow' && old.limit && rule.limit && rule.limit.amount < old.limit.amount && strict(rule) < strict(old)));
  const at = before === -1 ? kept.length : current.slice(0, before).filter(old => kept.includes(old)).length;
  const rules = [...kept.slice(0, at), rule, ...kept.slice(at)];
  return { rules, rule, replaced, ...beside(rules, rule) };
}

function beside(rules: readonly PolicyRule[], rule: PolicyRule): Pick<PlacedRule, 'decides' | 'notes'> {
  const same = rules.filter(r => sameSubject(r, rule));
  const first = new Set<string>();
  let decides = false;
  for (const q of narrowingGrid(same) ?? []) {
    if (q.verb !== rule.verb || q.merchant !== merchantOf(rule) || q.to !== rule.when) continue;
    if (rule.limit && !(q.amount?.currency === rule.limit.currency && q.amount.amount <= rule.limit.amount)) continue;
    const a = answer(same, q);
    if (a.rule_id === rule.id) decides = true;
    else if (a.rule_id && a.strict !== strict(rule)) first.add(a.rule_id);
  }
  const above = new Set<string>();
  for (const q of rule.limit ? narrowingGrid(rules.filter(r => r.verb === rule.verb)) ?? [] : []) {
    if (q.verb !== rule.verb || (rule.merchant ? q.merchant !== merchantOf(rule) : q.merchant && rules.some(r => merchantOf(r) === q.merchant)) || (rule.when && q.to !== rule.when)) continue;
    if (q.amount?.currency !== rule.limit!.currency || q.amount.amount <= rule.limit!.amount) continue;
    const a = answer(rules, q);
    if (a.decision === 'allow' && a.rule_id) above.add(a.rule_id);
  }
  const line = (id: string) => describeRule(rules.find(r => r.id === id)!);
  return { decides: decides || first.size === 0, notes: [
    ...[...first].map(id => `Where both apply, this rule still answers first: ${line(id)}.`),
    ...[...above].map(id => `More than ${formatLimit(rule.limit!)} is still allowed by: ${line(id)}.`),
  ] };
}

/**
 * Pairs an earlier gbrain left behind: a later rule restates an earlier one, and the earlier one still changes the answer
 * (a lowered limit beside the higher one, a plain allow beside a preset's ask).
 */
export function leftoverRules(rules: readonly PolicyRule[]): Array<{ earlier: PolicyRule; later: PolicyRule }> {
  return rules.flatMap((later, j) => rules.slice(0, j).filter(earlier => restates(later, earlier)
    && (narrowingGrid([earlier, later]) ?? []).some(q => answer([earlier, later], q).strict !== answer([later], q).strict)).map(earlier => ({ earlier, later })));
}

export const leftoverLine = (l: { earlier: PolicyRule; later: PolicyRule }): string =>
  `${describeRule(l.earlier)} still answers although ${describeRule(l.later)} was set after it. Set the rule you want again and it takes the place of the other, or delete one with gbrain policy edit.`;
