/**
 * What `gbrain policy allow|ask|deny` changes (#13485). A new rule takes the place of the one it restates and of no other
 * rule, and the command says which rule it replaced and which one still answers beside it. Which rules match is decided by
 * what they say (verb, merchant, recipient, limit), never by the id, because an id keeps only a-z and 0-9.
 */
import { createHash } from 'node:crypto';
import { evaluatePolicy, type PolicyQuery, type PolicyVerdict } from './evaluate.ts';
import { formatLimit, type PolicyRule } from './fence.ts';
import { RECIPIENT_CLASSES } from '../agent-verbs.ts';
import { amountGrid, narrowingGrid, OTHER_MERCHANT } from './narrowing.ts';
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

/** What the rules themselves say: no budget has been used yet, except that of `usedUp`. */
function answer(rules: readonly PolicyRule[], q: PolicyQuery, usedUp?: string): PolicyVerdict & { strict: number } {
  const verdict = evaluatePolicy(rules, q, new Map(rules.map(r => [r.id, { spent: r.id === usedUp ? r.limit?.amount ?? 0 : 0, held: 0 }])));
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
  const taken = new Set(kept.map(old => old.id));
  const says = JSON.stringify([named.verb, merchantOf(named), named.when, named.limit, windowOf(named)]);
  let rule = named;
  for (let n = 0; taken.has(rule.id); n++) rule = { ...named, id: `${named.id.slice(0, 55)}-${createHash('sha256').update(`${says}${n || ''}`).digest('hex').slice(0, 8)}` };
  // Of two allows of one level that cover the same action the first one answers. The one about fewer actions goes first.
  const order = kept.map(old => goesFirst(rule, old));
  const from = order.lastIndexOf('old') + 1;
  const to = order.includes('new') ? order.indexOf('new') : kept.length;
  const place = current.findIndex(old => replaced.includes(old));
  const inherited = place === -1 ? kept.length : current.slice(0, place).filter(old => kept.includes(old)).length;
  // Rules already out of order can rule out both; then the new one goes first unless it would pass a stricter, narrower one.
  const passes = order.some((o, i) => o === 'old' && i >= to && strict(kept[i]!) > strict(rule));
  const index = from <= to ? Math.min(to, Math.max(from, inherited)) : passes ? from : to;
  const rules = [...kept.slice(0, index), rule, ...kept.slice(index)];
  return { rules, rule, replaced, ...beside(current, rules, rule, replaced) };
}

/** Which of two allows must stand first, or null when their order changes no answer. */
function goesFirst(rule: PolicyRule, old: PolicyRule): 'new' | 'old' | null {
  const level = (r: PolicyRule) => (r.merchant ? 0 : r.when || r.limit ? 1 : 2);
  if (old.verb !== rule.verb || old.decision !== 'allow' || rule.decision !== 'allow' || level(old) !== level(rule)) return null;
  if (merchantOf(old) !== merchantOf(rule) || (old.when && rule.when && old.when !== rule.when)) return null;
  if (old.limit && rule.limit && old.limit.currency !== rule.limit.currency) return null;
  if (old.when !== rule.when) return rule.when ? 'new' : 'old';
  const amount = (r: PolicyRule) => r.limit?.amount ?? Infinity;
  if (amount(rule) !== amount(old)) return amount(rule) < amount(old) ? 'new' : 'old';
  return strict(rule) === strict(old) ? null : strict(rule) > strict(old) ? 'new' : 'old';
}

/**
 * Every kind of action at one merchant that the rules about this verb tell apart. `own`: the ones the new rule is about,
 * not one that another rule names by its recipient. One merchant at a time keeps the size small in a full policy.
 */
function situations(rules: readonly PolicyRule[], rule: PolicyRule, merchant = merchantOf(rule) ?? OTHER_MERCHANT): Array<{ q: PolicyQuery; own: boolean }> {
  const about = rules.filter(r => r.verb === rule.verb && (!r.merchant || merchantOf(r) === merchant));
  const named = new Set(about.flatMap(r => (r.when ? [r.when] : [])));
  const plain = RECIPIENT_CLASSES.filter(to => !named.has(to));
  const own = (to: PolicyQuery['to']) => (rule.when ? to === rule.when : plain.length ? !!to && plain.includes(to) : to === undefined);
  return [undefined, ...RECIPIENT_CLASSES].flatMap(to => amountGrid(about).map(amount => ({
    q: { verb: rule.verb, merchant, ...(to ? { to } : {}), ...(amount ? { amount } : {}) }, own: own(to) })));
}

/** Recipient rules that stay but answer less strictly than before, because the new rule comes first. */
function loosened(before: readonly PolicyRule[], after: readonly PolicyRule[], rule: PolicyRule, replaced: readonly PolicyRule[]): string[] {
  const gone = new Set(replaced.map(r => r.id));
  return [...new Set(situations([...before, rule], rule).filter(s => !s.own).flatMap(({ q }) => {
    const now = answer(after, q).strict;
    if (now >= answer(before, q).strict) return [];
    return before.filter(r => r.when && !gone.has(r.id) && answer([r], q).rule_id === r.id && answer([r], q).strict > now).map(r => r.id);
  }))];
}

/** A rule for everyone also covers each merchant that has a rule of its own. */
const merchantsUnder = (rules: readonly PolicyRule[], rule: PolicyRule): string[] => rule.merchant ? [merchantOf(rule)!]
  : [OTHER_MERCHANT, ...new Set(rules.flatMap(r => (r.verb === rule.verb && r.merchant ? [merchantOf(r)!] : [])))];

/** Limits that stay but no longer hold back what goes over them, because the new rule allows it. */
function outgrown(before: readonly PolicyRule[], after: readonly PolicyRule[], rule: PolicyRule): string[] {
  if (rule.decision !== 'allow') return [];
  const limits = after.filter(old => old.id !== rule.id && old.verb === rule.verb && old.decision === 'allow' && old.limit);
  const found = new Set<string>();
  for (const merchant of merchantsUnder(after, rule)) for (const { q } of situations(after, rule, merchant)) for (const old of limits) {
    if (found.has(old.id) || (old.merchant && merchantOf(old) !== merchant) || (old.when && old.when !== q.to) || q.amount?.currency !== old.limit!.currency) continue;
    // A rule about one merchant or recipient is meant to go past a general limit; going past a used-up budget is always said.
    const over = q.amount.amount > old.limit!.amount;
    if (over ? (rule.merchant || rule.when) && !old.merchant && !old.when : windowOf(old) === 'per_action') continue;
    const usedUp = over ? undefined : old.id;
    const now = answer(after, q, usedUp);
    if (now.rule_id === rule.id && now.strict < answer(before, q, usedUp).strict) found.add(old.id);
  }
  return [...found];
}

const MAX_NAMED = 5;

function beside(before: readonly PolicyRule[], rules: readonly PolicyRule[], rule: PolicyRule, replaced: readonly PolicyRule[]): Pick<PlacedRule, 'decides' | 'notes'> {
  const stricter = new Set<string>();
  const looser = new Set<string>();
  const above = new Set<string>();
  const usedUp = new Set<string>();
  let decides = false;
  for (const merchant of merchantsUnder(rules, rule)) for (const { q, own } of situations(rules, rule, merchant)) {
    if ((rule.when && q.to !== rule.when) || (rule.limit && q.amount?.currency !== rule.limit.currency)) continue;
    const covered = !rule.limit || q.amount!.amount <= rule.limit.amount;
    const a = answer(rules, q);
    if (!covered) { if (a.decision === 'allow' && a.rule_id) above.add(a.rule_id); continue; }
    if (a.rule_id === rule.id) decides ||= own;
    else if (a.rule_id && a.strict < strict(rule)) looser.add(a.rule_id);
    else if (a.rule_id && a.strict > strict(rule) && own) stricter.add(a.rule_id);
    if (windowOf(rule) === 'per_action') continue;
    const after = answer(rules, q, rule.id);
    if (after.decision === 'allow' && after.rule_id && after.rule_id !== rule.id) usedUp.add(after.rule_id);
  }
  const line = (says: string, ids: Iterable<string>): string[] => {
    const named = [...ids].map(id => describeRule(rules.find(r => r.id === id)!));
    const more = named.length - MAX_NAMED;
    return named.length ? [`${says}: ${named.slice(0, MAX_NAMED).join('; ')}${more > 0 ? `; and ${more} more (gbrain policy show)` : ''}.`] : [];
  };
  return { decides: decides || (stricter.size === 0 && looser.size === 0), notes: [
    ...line('Stricter, and still answering first where it applies', stricter),
    ...line('Looser, and still answering first where it applies', looser),
    ...line(`More than ${rule.limit ? formatLimit(rule.limit) : ''} is still allowed by`, [...above].filter(id => !looser.has(id))),
    ...line('When this budget is used up, still allowed by', [...usedUp].filter(id => !looser.has(id) && !above.has(id))),
    ...line('The new rule also allows what goes over this limit', outgrown(before, rules, rule)),
    ...line('The new rule now answers before', loosened(before, rules, rule, replaced)),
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
