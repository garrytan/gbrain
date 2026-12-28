/**
 * Action ledger ops (L2): log_action records an outside action an agent took (or moves a proposed
 * one on), ledger reads the caller's totals, get_action reads one action back and ledger_entries
 * lists them, and policy_reserve checks the agent policy with its budget windows and holds the
 * amount in one locked step. A budget is advice unless the owner turned
 * enforcement on (gbrain policy enforce enforced): then a spent budget refuses
 * policy_budget_exhausted before anything is held.
 */
import type { Operation, OperationContext } from './contract.ts';
import { AGENT_VERBS, RECIPIENT_CLASSES, SPEND_PURPOSES, isAgentVerb, isRecipientClass } from '../agent-verbs.ts';
import { invalidParam } from './op-fix.ts';
import { parseLimit } from '../policy/fence.ts';
import { ACTION_STATUSES, APPROVERS, SAVED_PERIODS } from '../ledger/action.ts';
import { decodeEntriesCursor, getLedgerAction, ledgerReader, ledgerReport, listLedgerEntries, logAction, parseSince, policyReserve, type LogActionInput } from '../ledger/store.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : undefined);

function verbOf(ctx: OperationContext, tool: string, v: unknown) {
  if (!isAgentVerb(v)) throw invalidParam(ctx, tool, 'verb', `verb must be one of ${AGENT_VERBS.join(', ')}.`, { choices: AGENT_VERBS });
  return v;
}

const log_action: Operation = {
  name: 'log_action',
  description: 'Record an outside action (send, spend, cancel...). Amounts need evidence (page slug) or estimated: true. action_id settles a policy_reserve hold. Retry with same request_id.',
  params: {
    verb: { type: 'string', required: true, enum: [...AGENT_VERBS], description: 'The outside action.' },
    summary: { type: 'string', description: 'What was done (≤200 chars; required when new).' },
    status: { type: 'string', enum: [...ACTION_STATUSES], description: 'Default done.' },
    purpose: { type: 'string', enum: [...SPEND_PURPOSES], description: 'For spend: buy or pay.' },
    counterparty: { type: 'string', description: 'Merchant, service or person.' },
    harness: { type: 'string', description: 'The agent or harness that acted.', fullSurfaceOnly: true },
    at: { type: 'string', description: 'When it happened (ISO time; default now).', fullSurfaceOnly: true },
    currency: { type: 'string', description: 'ISO code for spent/saved.' },
    spent: { type: 'number', description: 'Money spent.' },
    saved: { type: 'number', description: 'Money saved, with saved_period.' },
    saved_period: { type: 'string', enum: [...SAVED_PERIODS], description: 'Never annualized.' },
    estimated: { type: 'boolean', description: 'Amount is estimated.' },
    minutes_saved: { type: 'number', description: 'Minutes saved (estimate until confirmed).' },
    evidence: { type: 'array', items: { type: 'object', properties: { ref: { type: 'string' }, note: { type: 'string' } } }, description: 'Page slugs (evidence when readable) or URLs.' },
    approval_by: { type: 'string', enum: [...APPROVERS], description: 'Who approved it: owner, policy or none.', fullSurfaceOnly: true },
    approval_rule: { type: 'string', description: 'The policy rule id that allowed it.', fullSurfaceOnly: true },
    policy_revision: { type: 'string', description: 'The policy revision policy_check returned.', fullSurfaceOnly: true },
    cost_usd: { type: 'number', description: 'What the agent run cost, as reported by the harness.', fullSurfaceOnly: true },
    supersedes: { type: 'string', description: 'The action_id this entry corrects.', fullSurfaceOnly: true },
    tool_use_id: { type: 'string', description: 'The harness tool call this records; a done record replaces what gbrain\'s policy hook recorded for that call and counts at least the amount the hook held.', fullSurfaceOnly: true },
    action_id: { type: 'string', description: 'Logged or reserved action_id.' },
    request_id: { type: 'string', description: 'UUID; reuse only to replay.' },
    owner_only: { type: 'boolean', description: 'Readable by the owner member only.', fullSurfaceOnly: true },
  },
  callShape: '{"verb":"cancel","summary":"Cancelled the acme-example trial","counterparty":"acme-example","saved":12,"currency":"USD","saved_period":"monthly","evidence":[{"ref":"inbox/acme-example-cancel"}],"request_id":"<uuid>"}',
  scope: 'write',
  mutating: true,
  idempotent: true,
  outputRedaction: { exempt: 'derived ledger fields (action id, status, claim basis, which evidence refs resolved); no page text' },
  cliHints: { name: 'log-action', hidden: true },
  annotations: { title: 'log_action (action ledger)', destructiveHint: true },
  handler: async (ctx, p) => {
    const verb = verbOf(ctx, 'log_action', p.verb);
    if (ctx.dryRun) return { dry_run: true, action: 'log_action', verb };
    const evidence = Array.isArray(p.evidence) ? p.evidence.map(e => (typeof e === 'string' ? { ref: e } : e)) as LogActionInput['evidence'] : undefined;
    return logAction(ctx, {
      verb, summary: str(p.summary), status: p.status as LogActionInput['status'], purpose: p.purpose as LogActionInput['purpose'],
      counterparty: str(p.counterparty), harness: str(p.harness), at: str(p.at), currency: str(p.currency), spent: num(p.spent), saved: num(p.saved),
      saved_period: p.saved_period as LogActionInput['saved_period'], estimated: typeof p.estimated === 'boolean' ? p.estimated : undefined,
      minutes_saved: num(p.minutes_saved), evidence, approval_by: p.approval_by as LogActionInput['approval_by'], approval_rule: str(p.approval_rule),
      policy_revision: str(p.policy_revision), cost_usd: num(p.cost_usd), supersedes: str(p.supersedes), action_id: str(p.action_id), request_id: str(p.request_id),
      tool_use_id: str(p.tool_use_id)?.slice(0, 200),
      ...(p.owner_only === true ? { owner_only: true } : {}),
    });
  },
};

const ledger: Operation = {
  name: 'ledger',
  description: 'Totals of the outside actions you can read for a window: minutes saved (confirmed by the user vs estimated), spent and saved per currency split by evidenced, user_confirmed and estimated, by verb and by counterparty, plus live budget holds. Computed by gbrain; a window too large to read returns state partial and the narrower call.',
  params: {
    since: { type: 'string', description: 'Start: <n>d (default 30d) or an ISO date, at most 3660 days back.' },
    verb: { type: 'string', enum: [...AGENT_VERBS], description: 'Only this verb.' },
    counterparty: { type: 'string', description: 'Only this counterparty.' },
  },
  scope: 'read',
  mutating: false,
  idempotent: true,
  outputRedaction: { exempt: 'derived totals over actions the caller can read; no page text' },
  cliHints: { name: 'ledger-totals', hidden: true },
  annotations: { title: 'ledger (action totals)', readOnlyHint: true },
  handler: async (ctx, p) => {
    const now = new Date();
    const since = parseSince(p.since, now);
    if (!since) throw invalidParam(ctx, 'ledger', 'since', 'since must be a number of days like 30d, or an ISO date.', { example: '30d' });
    if (p.verb !== undefined) verbOf(ctx, 'ledger', p.verb);
    return ledgerReport(ctx.engine, ledgerReader(appliesRemoteReadPolicy(ctx.remote), ctx), { since, until: new Date(now.getTime() + 1), verb: p.verb as never, counterparty: str(p.counterparty) }, now);
  },
};

const policy_reserve: Operation = {
  name: 'policy_reserve',
  description: 'Before a spend, check the agent policy with its day, week and month budgets and hold the amount for 24 hours, in one step, so two agents cannot both use the last of a budget. Returns the policy_check answer and the reservation; settle it with log_action {action_id, status: "done", spent} after you act (with no amount the held amount is recorded as an estimate). A deny holds nothing.',
  params: {
    verb: { type: 'string', required: true, enum: [...AGENT_VERBS], description: 'The outside action.' },
    amount: { type: 'number', required: true, description: 'The amount to hold.' },
    currency: { type: 'string', required: true, description: 'Three-letter currency code, like USD.' },
    summary: { type: 'string', required: true, description: 'What the agent is about to do, at most 200 characters.' },
    merchant: { type: 'string', description: 'Merchant or service, when a rule may name it.' },
    to: { type: 'string', enum: [...RECIPIENT_CLASSES], description: 'Who it reaches: self, household, known or new.' },
    purpose: { type: 'string', enum: [...SPEND_PURPOSES], description: 'For spend: buy or pay.' },
    harness: { type: 'string', description: 'The agent or harness that will act.' },
    request_id: { type: 'string', description: 'A UUID; reuse it only to replay the same call.' },
    owner_only: { type: 'boolean', description: 'Label the hold readable by the owner member only.' },
    dispatch: { type: 'boolean', description: 'You act right after this answer: the hold counts until log_action settles it, never expiring, so a lost result never leaves the budget.' },
  },
  callShape: '{"verb":"spend","amount":40,"currency":"USD","merchant":"acme-example","summary":"Reorder printer ink","request_id":"<uuid>"}',
  scope: 'write',
  mutating: true,
  idempotent: true,
  outputRedaction: { exempt: 'derived decision and budget fields from the owner-approved policy and the caller\'s readable actions; no page text' },
  cliHints: { name: 'policy-reserve', hidden: true },
  annotations: { title: 'policy_reserve (budget hold)', destructiveHint: false },
  handler: async (ctx, p) => {
    const verb = verbOf(ctx, 'policy_reserve', p.verb);
    const amount = typeof p.amount === 'number' ? parseLimit(`${p.amount} ${typeof p.currency === 'string' ? p.currency : ''}`) : null;
    if (!amount) throw invalidParam(ctx, 'policy_reserve', 'amount', 'Pass amount as a number with currency as a three-letter code (amount 40, currency USD).', { example: 40 });
    if (p.to !== undefined && !isRecipientClass(p.to)) throw invalidParam(ctx, 'policy_reserve', 'to', 'to must be self, household, known or new.', { choices: RECIPIENT_CLASSES });
    const summary = str(p.summary);
    if (!summary) throw invalidParam(ctx, 'policy_reserve', 'summary', 'summary is required.', { example: 'Reorder printer ink' });
    if (ctx.dryRun) return { dry_run: true, action: 'policy_reserve', verb };
    return policyReserve(ctx, { verb, amount, summary, merchant: str(p.merchant)?.slice(0, 200), to: p.to as never, purpose: p.purpose as never, harness: str(p.harness), request_id: str(p.request_id), ...(p.owner_only === true ? { owner_only: true } : {}), ...(p.dispatch === true ? { dispatch: true } : {}) });
  },
};

const ENTRIES_MAX = 200;

const get_action: Operation = {
  name: 'get_action',
  description: 'Read one logged action by action_id or by the request_id you sent. After a lost response, call this instead of acting again.',
  params: {
    action_id: { type: 'string', description: 'actions/YYYY/MM/<id>.' },
    request_id: { type: 'string', description: 'The request_id you sent.' },
  },
  callShape: '{"request_id":"<the uuid you sent with log_action>"}',
  scope: 'read',
  mutating: false,
  idempotent: true,
  outputRedaction: { exempt: 'the fields of one action page the caller can already read with get_page (verb, status, amounts, minutes, claim basis, approval, readers, and the agent-written summary and evidence refs, which are the page body in practice); no fingerprints' },
  cliHints: { name: 'get-action', hidden: true },
  annotations: { title: 'get_action', readOnlyHint: true },
  handler: async (ctx, p) => {
    const action_id = str(p.action_id);
    const request_id = str(p.request_id);
    if (!action_id === !request_id) throw invalidParam(ctx, 'get_action', action_id ? 'request_id' : 'action_id', 'Pass exactly one of action_id or request_id.', { example: 'actions/2026/11/<id>' });
    return getLedgerAction(ctx, { action_id, request_id });
  },
};

const ledger_entries: Operation = {
  name: 'ledger_entries',
  description: 'List the outside actions you can read in a window, newest first: verb, status, amounts, minutes saved, claim basis and approval per action. Filter by verb, status, counterparty or harness; pass next_cursor back for the next page. A window too large to read returns state partial and the narrower call.',
  params: {
    since: { type: 'string', description: 'Start: <n>d (default 30d) or an ISO date, at most 3660 days back.' },
    verb: { type: 'string', enum: [...AGENT_VERBS], description: 'Only this verb.' },
    status: { type: 'string', enum: [...ACTION_STATUSES], description: 'Only this status.' },
    counterparty: { type: 'string', description: 'Only this counterparty.' },
    harness: { type: 'string', description: 'Only actions this agent or harness logged.' },
    limit: { type: 'number', description: `Entries per page, 1 to ${ENTRIES_MAX} (default 50).` },
    cursor: { type: 'string', description: 'next_cursor from the previous page, sent with the same filters.' },
  },
  scope: 'read',
  mutating: false,
  idempotent: true,
  outputRedaction: { exempt: 'the fields of action pages the caller can already read with get_page (verb, status, amounts, minutes, claim basis, approval, readers, and the agent-written summary and evidence refs, which are the page body in practice); no fingerprints' },
  cliHints: { name: 'ledger-entries', hidden: true },
  annotations: { title: 'ledger_entries (list ledger actions)', readOnlyHint: true },
  handler: async (ctx, p) => {
    const now = new Date();
    const since = parseSince(p.since, now);
    if (!since) throw invalidParam(ctx, 'ledger_entries', 'since', 'since must be a number of days like 30d, or an ISO date.', { example: '30d' });
    if (p.verb !== undefined) verbOf(ctx, 'ledger_entries', p.verb);
    if (p.status !== undefined && !(ACTION_STATUSES as readonly unknown[]).includes(p.status)) throw invalidParam(ctx, 'ledger_entries', 'status', `status must be one of ${ACTION_STATUSES.join(', ')}.`, { choices: ACTION_STATUSES });
    const limit = p.limit === undefined ? 50 : p.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > ENTRIES_MAX) throw invalidParam(ctx, 'ledger_entries', 'limit', `limit must be a whole number from 1 to ${ENTRIES_MAX}.`, { example: 50 });
    const cursor = str(p.cursor);
    if (cursor && !decodeEntriesCursor(cursor)) throw invalidParam(ctx, 'ledger_entries', 'cursor', 'cursor must be the next_cursor a previous ledger_entries call returned.', { example: '<next_cursor>' });
    return listLedgerEntries(ctx.engine, ledgerReader(appliesRemoteReadPolicy(ctx.remote), ctx), { since, until: new Date(now.getTime() + 1), verb: p.verb as never, status: p.status as never,
      counterparty: str(p.counterparty), harness: str(p.harness), limit, cursor });
  },
};

export const ledgerOperations: Operation[] = [log_action, ledger, get_action, ledger_entries, policy_reserve];
