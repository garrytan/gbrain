/**
 * Ledger arithmetic (L2), computed by core and never by a model: totals over a window split by
 * claim basis, verb and counterparty, the spend a budget window has used, and the weekly digest.
 * Money is summed per currency (no exchange rates) and saved money per period (never annualized).
 * Minutes saved are totalled in two buckets: confirmed (the owner confirmed that number, minutes_confirmed)
 * and estimated (everything else, older actions included); one action adds at most MINUTES_CAP_PER_ACTION
 * to either bucket, and the totals say how many were capped. A superseded action, or one that failed, was cancelled or was
 * reversed, counts nothing; a live hold counts toward budgets, an expired one counts nothing. Sums run in millionths
 * of a unit (policy/evaluate.ts toMicros), so decimal amounts add exactly.
 */
import type { AgentVerb } from '../agent-verbs.ts';
import { MICROS, toMicros, type WindowUsage } from '../policy/evaluate.ts';
import type { ActionRecord, ClaimBasis, SavedPeriod } from './action.ts';

export interface StoredAction { slug: string; record: ActionRecord }
export type BudgetWindow = 'day' | 'week' | 'month';

type ByCurrency = Record<string, number>;
type ByBasis = Record<ClaimBasis, ByCurrency>;
const emptyBasis = (): ByBasis => ({ evidenced: {}, user_confirmed: {}, estimated: {} });
const add = (bucket: ByCurrency, currency: string, amount: number) => { bucket[currency] = (toMicros(bucket[currency] ?? 0) + toMicros(amount)) / MICROS; };

export function windowStart(window: BudgetWindow, now: Date): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (window === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (window === 'month') d.setUTCDate(1);
  return d;
}

/** When the window holding `now` ends and the next one starts (UTC), the time a spent budget resets. */
export function windowEnd(window: BudgetWindow, now: Date): Date {
  const d = windowStart(window, now);
  if (window === 'day') d.setUTCDate(d.getUTCDate() + 1);
  if (window === 'week') d.setUTCDate(d.getUTCDate() + 7);
  if (window === 'month') d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
}

/**
 * A hold counts while its action is proposed or approved and the hold has not expired. A dispatched hold (R2-G: the
 * action was let through, and its result may have been lost) never expires: it counts until log_action settles it.
 */
export function holdLive(a: ActionRecord, now: Date): boolean {
  return !!a.hold && (a.action.status === 'proposed' || a.action.status === 'approved') && (a.hold.dispatched_at !== undefined || Date.parse(a.hold.expires_at) > now.getTime());
}

export function holdExpired(a: ActionRecord, now: Date): boolean {
  return !!a.hold && (a.action.status === 'proposed' || a.action.status === 'approved') && !holdLive(a, now);
}

/** The actions that still count: done, and not superseded by a correction that was applied (done, or done and then reversed). */
export function countedActions(rows: readonly StoredAction[]): StoredAction[] {
  const superseded = new Set(rows.filter(r => r.record.action.status === 'done' || r.record.action.status === 'reversed').map(r => r.record.supersedes).filter((s): s is string => !!s));
  return rows.filter(r => r.record.action.status === 'done' && !superseded.has(r.slug));
}

/** The most one action adds to a minutes total (8 hours); a larger estimate is counted at this and reported as capped. */
export const MINUTES_CAP_PER_ACTION = 480;

export interface MinutesTotals { confirmed: number; estimated: number; confirmed_actions: number; estimated_actions: number; capped: number }

export interface LedgerTotals {
  actions: number;
  minutes: MinutesTotals;
  spent: ByBasis;
  saved: Record<SavedPeriod, ByBasis>;
  by_verb: Record<string, { actions: number; spent: ByCurrency }>;
  by_counterparty: Array<{ counterparty: string; actions: number; spent: ByCurrency; saved: ByCurrency }>;
  holds: { live: number; held: ByCurrency; expired_unconfirmed: number };
}

const MAX_COUNTERPARTIES = 20;

/** Totals over rows; `keep` filters after corrections are resolved, so a filter never brings back a corrected action. */
export function ledgerTotals(rows: readonly StoredAction[], now: Date, keep: (row: StoredAction) => boolean = () => true): LedgerTotals {
  const counted = countedActions(rows).filter(keep);
  const out: LedgerTotals = { actions: counted.length, minutes: { confirmed: 0, estimated: 0, confirmed_actions: 0, estimated_actions: 0, capped: 0 }, spent: emptyBasis(), saved: { one_time: emptyBasis(), monthly: emptyBasis(), yearly: emptyBasis() }, by_verb: {}, by_counterparty: [], holds: { live: 0, held: {}, expired_unconfirmed: 0 } };
  const parties = new Map<string, { counterparty: string; actions: number; spent: ByCurrency; saved: ByCurrency }>();
  for (const { record: a } of counted) {
    const verb = (out.by_verb[a.action.verb] ??= { actions: 0, spent: {} });
    verb.actions++;
    const key = a.action.counterparty?.trim().toLowerCase();
    const party = key ? (parties.get(key) ?? parties.set(key, { counterparty: a.action.counterparty!.trim(), actions: 0, spent: {}, saved: {} }).get(key)!) : null;
    if (party) party.actions++;
    if (a.minutes_saved !== undefined && a.minutes_saved > 0) {
      const confirmed = a.minutes_confirmed === true;
      if (a.minutes_saved > MINUTES_CAP_PER_ACTION) out.minutes.capped++;
      out.minutes[confirmed ? 'confirmed' : 'estimated'] += Math.min(a.minutes_saved, MINUTES_CAP_PER_ACTION);
      out.minutes[confirmed ? 'confirmed_actions' : 'estimated_actions']++;
    }
    const m = a.money;
    if (!m) continue;
    if (m.spent !== undefined) { add(out.spent[a.claim_basis], m.currency, m.spent); add(verb.spent, m.currency, m.spent); if (party) add(party.spent, m.currency, m.spent); }
    if (m.saved !== undefined && m.saved_period) { add(out.saved[m.saved_period][a.claim_basis], m.currency, m.saved); if (party) add(party.saved, `${m.currency} ${m.saved_period}`, m.saved); }
  }
  out.minutes.confirmed = Math.round(out.minutes.confirmed * 100) / 100;
  out.minutes.estimated = Math.round(out.minutes.estimated * 100) / 100;
  for (const { record: a } of rows.filter(keep)) {
    if (holdLive(a, now)) { out.holds.live++; add(out.holds.held, a.hold!.currency, a.hold!.amount); }
    else if (holdExpired(a, now)) out.holds.expired_unconfirmed++;
  }
  out.by_counterparty = [...parties.values()].sort((x, y) => y.actions - x.actions || x.counterparty.localeCompare(y.counterparty)).slice(0, MAX_COUNTERPARTIES);
  return out;
}


/**
 * What a budget window has used for one verb (and merchant, when the rule names one) in one currency: done spend
 * since the window started, and every hold still live now, whenever it was made, since it is money not yet spent.
 */
export function windowUsage(rows: readonly StoredAction[], q: { verb: AgentVerb; merchant?: string; currency: string; since: Date }, now: Date): WindowUsage {
  const merchant = q.merchant?.trim().toLowerCase();
  const matches = (a: ActionRecord) => a.action.verb === q.verb && (merchant === undefined || a.action.counterparty?.trim().toLowerCase() === merchant);
  let spent = 0;
  for (const { record: a } of countedActions(rows)) {
    if (matches(a) && Date.parse(a.action.at) >= q.since.getTime() && a.money?.currency === q.currency && a.money.spent !== undefined) spent += toMicros(a.money.spent);
  }
  let held = 0;
  for (const { record: a } of rows) if (matches(a) && holdLive(a, now) && a.hold!.currency === q.currency) held += toMicros(a.hold!.amount);
  return { spent: spent / MICROS, held: held / MICROS };
}

const money = (bucket: ByCurrency) => Object.entries(bucket).map(([c, n]) => `${n.toFixed(2)} ${c}`).join(', ') || 'none';

/** 45 min, 2 h, 2 h 5 min. */
export function formatMinutes(minutes: number): string {
  const whole = Math.round(minutes);
  const h = Math.floor(whole / 60);
  const m = whole % 60;
  return h === 0 ? `${m} min` : m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/**
 * The one-line value summary: minutes you confirmed first, then what agents estimate on top, then saved money by
 * claim basis. Deterministic text from the totals, no model call.
 */
export function valueLine(t: LedgerTotals): string {
  const m = t.minutes;
  const plural = (n: number) => (n === 1 ? 'action' : 'actions');
  let line = Math.round(m.confirmed) > 0 ? `Time saved: ${formatMinutes(m.confirmed)} confirmed by you` : 'Time saved: none confirmed by you yet';
  if (m.estimated_actions > 0) line += `; agents estimate ${formatMinutes(m.estimated)} more over ${m.estimated_actions} ${plural(m.estimated_actions)}`;
  if (m.capped > 0) line += ` (${m.capped} ${plural(m.capped)} counted at most ${formatMinutes(MINUTES_CAP_PER_ACTION)} each)`;
  const saved = (basis: ClaimBasis) => (['one_time', 'monthly', 'yearly'] as const)
    .flatMap(p => Object.entries(t.saved[p][basis]).map(([c, n]) => `${n.toFixed(2)} ${c} ${p.replace('_', ' ')}`)).join(', ') || 'none';
  return `${line}. Money saved: with evidence ${saved('evidenced')}; confirmed by you ${saved('user_confirmed')}; estimated ${saved('estimated')}.`;
}

/** The weekly digest: deterministic text from the same totals, no model call. */
export function renderDigest(rows: readonly StoredAction[], since: Date, until: Date, now: Date): string {
  const t = ledgerTotals(rows, now);
  const sum = (b: ByBasis) => ({ evidenced: money(b.evidenced), user_confirmed: money(b.user_confirmed), estimated: money(b.estimated) });
  const spent = sum(t.spent);
  const lines = [
    `# What your agents did: ${since.toISOString().slice(0, 10)} to ${until.toISOString().slice(0, 10)}`,
    '',
    `${t.actions} outside actions done.`,
    '',
    valueLine(t),
    '',
    `Spent with evidence: ${spent.evidenced}. Confirmed by you: ${spent.user_confirmed}. Estimated: ${spent.estimated}.`,
  ];
  for (const period of ['one_time', 'monthly', 'yearly'] as const) {
    const s = sum(t.saved[period]);
    if (s.evidenced === 'none' && s.user_confirmed === 'none' && s.estimated === 'none') continue;
    lines.push(`Saved (${period.replace('_', ' ')}): with evidence ${s.evidenced}; confirmed by you ${s.user_confirmed}; estimated ${s.estimated}.`);
  }
  lines.push('', '## By verb', '');
  for (const [verb, v] of Object.entries(t.by_verb).sort(([a], [b]) => a.localeCompare(b))) lines.push(`- ${verb}: ${v.actions} (spent ${money(v.spent)})`);
  if (t.by_counterparty.length) {
    lines.push('', '## By counterparty', '');
    for (const p of t.by_counterparty) lines.push(`- ${p.counterparty}: ${p.actions} (spent ${money(p.spent)})`);
  }
  const unconfirmed = rows.filter(r => holdExpired(r.record, now));
  if (unconfirmed.length) {
    lines.push('', '## Unconfirmed holds', '', 'These budget holds expired without a logged result, so they count toward nothing:', '');
    for (const r of unconfirmed) lines.push(`- ${r.slug}: ${r.record.action.verb}, ${r.record.hold!.amount.toFixed(2)} ${r.record.hold!.currency}, ${r.record.action.summary}`);
  }
  return lines.join('\n') + '\n';
}
