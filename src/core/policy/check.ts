/**
 * policy_check and agent_policy answers (derived fields only). The policy page is forced private,
 * so it is read server-side and a caller sees the decision, the rule id, the served revision, the
 * policy state and the rules that apply to it, never the page.
 */
import type { BrainEngine } from '../engine.ts';
import type { Action } from '../agent-output.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import type { AgentVerb, RecipientClass } from '../agent-verbs.ts';
import { callerAccessRecord, currentCallerAccess } from '../search/private-visibility.ts';
import { currentReadMode } from '../access/scope-read.ts';
import { evaluatePolicy, MICROS, toMicros, type PolicyQuery, type PolicyVerdict, type WindowUsage } from './evaluate.ts';
import { formatLimit, type PolicyLimit, type PolicyRule } from './fence.ts';
import { CHANGE_NOTICE_MS, resolvePolicy, type PolicyScope, type PolicyState, type ServedPolicy } from './store.ts';
import { readEnforcement, unverifiedFix, type EnforcementMode, type EnforcementRead } from './enforcement.ts';
import { requiresApproval, strictness } from './table.ts';
import { visibleText } from './visible-text.ts';
import { windowEnd, type BudgetWindow } from '../ledger/totals.ts';

export { APPROVAL_VERBS } from './table.ts';

export const HARNESS_APPROVALS_LINE = 'Advice only: keep following your harness\'s own approvals, and ask the user whenever requires_approval is true.';
const MODE_NOTES: Record<EnforcementMode, string> = {
  advisory: HARNESS_APPROVALS_LINE,
  enforced: 'Enforced: gbrain refuses its own outside actions this policy denies or asks about; ask the user whenever requires_approval is true, and keep your harness\'s own approvals too.',
  host: 'Your host decides: this answer is advice only and gbrain never overrides your host\'s approvals.',
};
/** Who decides whether the action runs: the harness (advisory), gbrain for its own actions (enforced) or the owner's host. */
const AUTHORITY: Record<EnforcementMode, 'harness' | 'gbrain' | 'host'> = { advisory: 'harness', enforced: 'gbrain', host: 'host' };

const STATE_RANK: Record<PolicyState, number> = { none: 0, ok: 1, changed_outside_gbrain: 2, unapproved: 3, malformed: 4 };

/**
 * The scopes this request reads. Local callers, owner credentials and unbound credentials (no audience, identity or
 * actor) read both. Every other remote caller (a member, a group, a guest, a several-member audience, an attested scope
 * read, a call with no access record) reads only the company policy, because the owner's policy page is private.
 */
export function callerScopes(remote: boolean): PolicyScope[] {
  if (!remote) return ['owner', 'company'];
  if (callerAccessRecord() === null || currentReadMode() === 'scope') return ['company'];
  const access = currentCallerAccess();
  const unbound = access.audience === null && access.identity.length === 0 && !access.actor;
  return access.owner || unbound ? ['owner', 'company'] : ['company'];
}

export interface ScopeView {
  scope: PolicyScope;
  policy_state: PolicyState;
  policy_revision: string | null;
  authoritative: boolean;
  /** The preset the approved rules were layered on, or null (user rules only, the form every approval before presets has). */
  preset: { name: string; version: string } | null;
  /** policy_upgrade_reapproval: an approval exists but no longer verifies after an upgrade or rollback; every verb asks until the owner accepts. */
  code?: 'policy_upgrade_reapproval';
  parse_error?: { line: number; column: number; message: string };
  foreign?: { revision: string; author: string };
}

function scopeView(p: ServedPolicy): ScopeView {
  return {
    scope: p.scope, policy_state: p.state, policy_revision: p.served_revision, authoritative: p.authoritative,
    preset: p.approval?.preset ? { name: p.approval.preset.name, version: p.approval.preset.version } : null, ...(p.reapproval ? { code: 'policy_upgrade_reapproval' as const } : {}),
    ...(p.parse_error ? { parse_error: p.parse_error } : {}), ...(p.foreign ? { foreign: p.foreign } : {}),
  };
}

/** The one next step a non-ok state carries: always a read the agent can run, or the owner's accept. */
export function stateFix(p: ServedPolicy): Action | null {
  const served = p.allows_withheld ? 'agents get only the deny and ask rules of the last approved revision, because one of its rules holds an unprintable character'
    : 'agents still get the last approved revision';
  if (p.allows_withheld && (p.state === 'malformed' || p.foreign?.revision === 'deleted')) return {
    argv: ['gbrain', 'policy', 'edit', ...(p.scope === 'company' ? ['--scope', 'company'] : [])], consent: [], actor: 'user', requires_exclusive: false,
    why: `In the ${p.scope} policy, ${served}. That lasts until the owner approves the rules again.`,
    user_message: 'Run this in your own terminal, check every rule, and remove the characters your editor shows as ^[ or similar: '
      + `gbrain policy edit${p.scope === 'company' ? ' --scope company' : ''}` };
  if (p.state === 'malformed') return { argv: ['gbrain', 'policy', 'show', '--check'], consent: [], actor: 'agent', requires_exclusive: false,
    why: `The ${p.scope} policy page is malformed at line ${p.parse_error?.line}, column ${p.parse_error?.column}, so ${p.authoritative ? served : 'every outside action answers ask'} until it is fixed.` };
  if (p.state === 'changed_outside_gbrain' && p.foreign && p.foreign.revision !== 'deleted') return {
    argv: ['gbrain', 'policy', 'accept', p.foreign.revision, ...(p.scope === 'company' ? ['--scope', 'company'] : [])], consent: [], actor: 'user', requires_exclusive: false,
    why: `The ${p.scope} policy page was changed outside gbrain (revision ${p.foreign.revision}, by ${p.foreign.author}); ${served}.`,
    user_message: 'Review the change, then run this in your own terminal, outside the agent session, to approve it: '
      + `gbrain policy accept ${p.foreign.revision}${p.scope === 'company' ? ' --scope company' : ''}` };
  if (p.state === 'unapproved' && p.reapproval && p.page_revision) return {
    argv: ['gbrain', 'policy', 'accept', p.page_revision, ...(p.scope === 'company' ? ['--scope', 'company'] : [])], consent: [], actor: 'user', requires_exclusive: false,
    why: `policy_upgrade_reapproval: the ${p.scope} policy's approval no longer verifies after an upgrade or rollback, so every outside action answers ask until the owner accepts revision ${p.page_revision} again (gbrain policy show lists it first).`,
    user_message: `Your agent policy needs approving again after the gbrain upgrade. Review it with gbrain policy show, then run this in your own terminal: gbrain policy accept ${p.page_revision}${p.scope === 'company' ? ' --scope company' : ''}` };
  if (p.state === 'unapproved') return { argv: ['gbrain', 'policy', 'show'], consent: [], actor: 'agent', requires_exclusive: false,
    why: `The ${p.scope} policy page has no owner approval, so every outside action answers ask until the owner accepts it.` };
  return null;
}

export interface PolicyCheckInput { verb: AgentVerb; amount?: PolicyLimit; merchant?: string; to?: RecipientClass }

/** Reads the action ledger for the windowed rules of one verb (ledger/store.ts usageLookup). */
export type UsageLookup = (rules: readonly PolicyRule[], q: { verb: AgentVerb }) => Promise<ReadonlyMap<string, WindowUsage | null>>;

export interface BudgetView { scope: PolicyScope; rule_id: string; window: string; limit: string; spent: number | null; held: number | null; left: number | null; advice: string }

function budgetView(scope: PolicyScope, rule: PolicyRule, used: WindowUsage | null | undefined): BudgetView {
  const limit = rule.limit!;
  if (!used) return { scope, rule_id: rule.id, window: rule.window!, limit: formatLimit(limit), spent: null, held: null, left: null, advice: `advice: the ${rule.window} budget could not be read` };
  const left = Math.max(0, Math.round((limit.amount - used.spent - used.held) * 100) / 100);
  return { scope, rule_id: rule.id, window: rule.window!, limit: formatLimit(limit), spent: used.spent, held: used.held, left, advice: `advice: ${left} ${limit.currency} left this ${rule.window}` };
}

/** A day, week or month cap this amount would pass (R2-S): in enforced mode it refuses before any hold, whatever a fallback rule says. */
export interface ExhaustedBudget { scope: PolicyScope; rule_id: string; policy_revision: string | null; window: BudgetWindow; limit: string; left: number; window_resets_at: string }

export interface PolicyCheckAnswer {
  decision: 'allow' | 'ask' | 'deny' | 'none';
  rule_id: string | null;
  scope: PolicyScope | null;
  policy_revision: string | null;
  policy_state: PolicyState;
  enforcement: EnforcementMode;
  /** Who decides whether it runs: the harness (advisory), gbrain for its own outside actions (enforced), or the owner's host. */
  authority: 'harness' | 'gbrain' | 'host';
  reason: string;
  note: string;
  scopes: ScopeView[];
  /** The decision table (table.ts): every ask, money and account verbs under a policy unless an owner rule says approval none, and with no policy only in enforced mode. */
  requires_approval: boolean;
  /** The day, week and month budgets that apply to this verb. */
  budgets?: BudgetView[];
  /** Set when the amount would pass a day, week or month cap. */
  exhausted?: ExhaustedBudget;
  /** The stored enforcement mode no longer verifies: in enforced mode every verb asks until the owner sets it again. */
  enforcement_unverified?: EnforcementRead['unverified'];
  fix?: Action;
}

/** A windowed allow or ask rule whose budget this amount draws on: same currency, merchant and recipient class. */
function budgetCovers(rule: PolicyRule, q: PolicyCheckInput): boolean {
  return rule.decision !== 'deny' && !!q.amount && q.amount.currency === rule.limit!.currency
    && (rule.merchant === undefined || rule.merchant.toLowerCase() === q.merchant?.trim().toLowerCase())
    && (rule.when === undefined || rule.when === q.to);
}

function exhaustedBy(p: ServedPolicy, rule: PolicyRule, q: PolicyCheckInput, used: WindowUsage | null | undefined, now: Date): ExhaustedBudget | null {
  const limit = rule.limit!;
  if (!used || !budgetCovers(rule, q) || !q.amount) return null;
  const usedMicros = toMicros(used.spent) + toMicros(used.held);
  if (usedMicros + toMicros(q.amount.amount) <= toMicros(limit.amount)) return null;
  return { scope: p.scope, rule_id: rule.id, policy_revision: p.served_revision, window: rule.window as BudgetWindow, limit: formatLimit(limit),
    left: Math.max(0, toMicros(limit.amount) - usedMicros) / MICROS, window_resets_at: windowEnd(rule.window as BudgetWindow, now).toISOString() };
}

/** policy_budget_exhausted: in enforced mode, policy_reserve and dispatch refuse with this before any hold. */
export function budgetExhausted(what: string, e: ExhaustedBudget): OperationError {
  return opError('policy_budget_exhausted', `The ${e.window} budget of rule ${e.rule_id} (${e.limit}) has ${e.left} left, less than this amount, so ${what} did not run and nothing was held.`,
    `Do not retry before ${e.window_resets_at}, when the ${e.window} budget resets; tell the user the budget is spent.`,
    { detail: `rule_id=${e.rule_id}; policy_revision=${e.policy_revision ?? ''}; window_resets_at=${e.window_resets_at}`, retryable: true,
      fix: { argv: ['gbrain', 'policy', 'check', 'spend', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Shows the budgets and what is left, read-only.' } });
}

/**
 * The enforced-mode overrides on one answer: a stored mode that no longer verifies asks for every verb, and a budget the
 * ledger could not read never counts as room (a merchant allow in an earlier tier would otherwise skip the cap).
 */
function failClosed(a: PolicyCheckAnswer, enforcement: EnforcementRead, unreadable: { scope: PolicyScope; revision: string | null; rule: PolicyRule } | null): PolicyCheckAnswer {
  if (enforcement.mode !== 'enforced' || a.decision === 'deny') return a;
  if (enforcement.unverified) return { ...a, decision: 'ask', requires_approval: true, reason: `the stored enforcement mode no longer verifies (policy_upgrade_reapproval), so every outside action asks; ${a.reason}` };
  if (unreadable && strictness(a.decision, a.requires_approval) < strictness('ask', true)) {
    return { ...a, decision: 'ask', requires_approval: true, rule_id: unreadable.rule.id, scope: unreadable.scope, policy_revision: unreadable.revision,
      reason: `the ${unreadable.rule.window} budget of rule ${unreadable.rule.id} could not be read from the action ledger, so the agent asks` };
  }
  return a;
}

export async function checkPolicy(engine: BrainEngine, q: PolicyCheckInput, scopes: PolicyScope[], opts: { usage?: UsageLookup; enforcement?: EnforcementRead; now?: Date } = {}): Promise<PolicyCheckAnswer> {
  const [served, enforcement] = await Promise.all([Promise.all(scopes.map(s => resolvePolicy(engine, s))), opts.enforcement ?? readEnforcement(engine)]);
  const mode = enforcement.mode;
  const live = served.filter(p => p.state !== 'none');
  const worst = served.reduce<ServedPolicy | null>((a, b) => (!a || STATE_RANK[b.state] > STATE_RANK[a.state] ? b : a), null);
  const fix = unverifiedFix(enforcement) ?? (worst ? stateFix(worst) : null);
  const common = { enforcement: mode, authority: AUTHORITY[mode], note: MODE_NOTES[mode], scopes: served.map(scopeView), policy_state: worst?.state ?? 'none' as PolicyState,
    ...(enforcement.unverified ? { enforcement_unverified: enforcement.unverified } : {}), ...(fix ? { fix } : {}) };
  if (!live.length) {
    return failClosed({ decision: 'none', rule_id: null, scope: null, policy_revision: null, requires_approval: requiresApproval({ decision: 'none', verb: q.verb, mode }), ...common,
      reason: mode === 'host' ? 'No agent policy is set and your host decides: follow its approvals.'
        : mode === 'enforced' ? 'No agent policy is set, and enforcement is on: ask the user first when requires_approval is true.'
        : 'No agent policy is set: follow your harness\'s own approvals.' }, enforcement, null);
  }
  const now = opts.now ?? new Date();
  let best: (PolicyVerdict & { scope: PolicyScope; revision: string | null; rule: PolicyRule | null; approval: boolean }) | null = null;
  let exhausted: ExhaustedBudget | null = null;
  let unreadable: { scope: PolicyScope; revision: string | null; rule: PolicyRule } | null = null;
  const budgets: BudgetView[] = [];
  for (const p of live) {
    const windowed = p.authoritative ? (p.allows_withheld ? p.approval!.rules : p.rules).filter(r => r.verb === q.verb && r.limit && r.window && r.window !== 'per_action') : [];
    // A usage read that fails is a budget gbrain could not read, which asks; it never ends the check with an error.
    const usage: ReadonlyMap<string, WindowUsage | null> = windowed.length && opts.usage
      ? await opts.usage(windowed, q).catch(() => new Map(windowed.map(r => [r.id, null] as const))) : new Map<string, WindowUsage | null>();
    budgets.push(...windowed.map(r => budgetView(p.scope, r, usage.get(r.id))));
    exhausted ??= windowed.map(r => exhaustedBy(p, r, q, usage.get(r.id), now)).find(e => e !== null) ?? null;
    const blind = windowed.find(r => budgetCovers(r, q) && !usage.get(r.id));
    if (blind) unreadable ??= { scope: p.scope, revision: p.served_revision, rule: blind };
    const verdict: PolicyVerdict = p.authoritative
      ? evaluatePolicy(p.rules, q as PolicyQuery, usage)
      : { decision: 'ask', rule_id: null, reason: p.state === 'malformed' ? `the ${p.scope} policy is malformed, so every outside action asks` : `the ${p.scope} policy has no owner approval, so every outside action asks` };
    const rule = verdict.rule_id ? p.rules.find(r => r.id === verdict.rule_id) ?? null : null;
    const scoped = { ...verdict, scope: p.scope, revision: p.served_revision, rule, approval: requiresApproval({ decision: verdict.decision, verb: q.verb, mode, rule }) };
    // The stricter scope wins, approval included: an owner allow that waives approval never cancels a company allow that requires it.
    if (!best || strictness(scoped.decision, scoped.approval) > strictness(best.decision, best.approval)) best = scoped;
  }
  return failClosed({ decision: best!.decision, rule_id: best!.rule_id, scope: best!.scope, policy_revision: best!.revision, reason: best!.reason,
    requires_approval: best!.approval,
    ...(budgets.length ? { budgets } : {}), ...(exhausted ? { exhausted } : {}), ...common }, enforcement, unreadable);
}

export interface RuleRow { scope: PolicyScope; id: string; verb: string; decision: string; when: string | null; limit: string | null; window: string | null; merchant: string | null; note: string | null }

function ruleRow(scope: PolicyScope, r: PolicyRule): RuleRow {
  return { scope, id: r.id, verb: r.verb, decision: r.decision, when: r.when ?? null, limit: r.limit ? formatLimit(r.limit) : null, window: r.window ?? null, merchant: r.merchant ?? null, note: r.note ?? null };
}

/** agent_policy: per scope the state, the served revision and the approved rules that apply, as rows. */
export async function describePolicy(engine: BrainEngine, scopes: PolicyScope[]) {
  const served = await Promise.all(scopes.map(s => resolvePolicy(engine, s)));
  const worst = served.reduce<ServedPolicy | null>((a, b) => (!a || STATE_RANK[b.state] > STATE_RANK[a.state] ? b : a), null);
  const enforcement = await readEnforcement(engine);
  const fix = unverifiedFix(enforcement) ?? (worst ? stateFix(worst) : null);
  const mode = enforcement.mode;
  return {
    policy_state: worst?.state ?? 'none',
    enforcement: mode,
    ...(enforcement.unverified ? { enforcement_unverified: enforcement.unverified } : {}),
    authority: AUTHORITY[mode],
    note: served.some(p => p.state !== 'none') || mode === 'host' ? MODE_NOTES[mode]
      : `No agent policy is set: follow your harness's own approvals${mode === 'enforced' ? ', and enforcement is on, so ask the user before an outside send, publish, delete or money action' : ''}.`,
    scopes: served.map(scopeView),
    rules: served.filter(p => p.authoritative).flatMap(p => p.rules.map(r => ruleRow(p.scope, r))),
    default_decision: served.some(p => p.state !== 'none') ? 'ask' : 'none',
    ...(fix ? { fix } : {}),
  };
}

/**
 * The policy line context_pack carries until the session-start delivery ledger lands: the state
 * when it is not ok, and the newest owner-confirmed change for a week, read from the approval's
 * stored proof (never from the config key alone).
 */
export async function policyStateForPack(engine: BrainEngine, remote: boolean, now = Date.now()): Promise<{ policy_state: Record<string, unknown> } | null> {
  const served = await Promise.all(callerScopes(remote).map(s => resolvePolicy(engine, s)));
  const live = served.filter(p => p.state !== 'none');
  if (!live.length) return null;
  const changed = live
    .filter(p => p.approval && !p.allows_withheld && now - Date.parse(p.approval.proof.at) < CHANGE_NOTICE_MS)
    .sort((a, b) => Date.parse(b.approval!.proof.at) - Date.parse(a.approval!.proof.at))[0];
  const worst = live.reduce((a, b) => (STATE_RANK[b.state] > STATE_RANK[a.state] ? b : a));
  const how = (m: string) => (m === 'terminal' ? 'confirmed in a terminal' : m === 'narrowing_only' ? 'tightened without a code, because it only narrowed what agents may do' : 'approved in the owner session');
  const notice = changed
    ? `Your agent policy changed: ${visibleText(changed.approval!.change)} by ${changed.approval!.proof.by} (${how(changed.approval!.proof.method)}, ${changed.approval!.proof.at.slice(0, 10)}).`
    : null;
  const fix = stateFix(worst);
  const enforcement = await readEnforcement(engine);
  return { policy_state: { state: worst.state, enforcement: enforcement.mode, ...(enforcement.unverified ? { enforcement_code: enforcement.unverified.code } : {}), scopes: live.map(scopeView), ...(notice ? { notice } : {}), ...(fix ? { fix: fix.why } : {}) } };
}
