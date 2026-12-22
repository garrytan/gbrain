/**
 * The spending caps gbrain reads as stored text (#13511), each with what its reader makes of that text. A reader falls
 * back to its default, or to 0, when it cannot read a value, so `gbrain config set` refuses a value the reader would not
 * apply as written, and `gbrain config get` and doctor `spend_caps` report one saved earlier. The families that already
 * refuse a bad value (decide.*, loops.*, fences.repair.*, facts.drain_*, chronicle.*) are not listed here.
 * test/spend-caps-refused.test.ts fails when a registered cap accepts a value nobody can read.
 */
import { opError, type OperationError } from '../ops/contract.ts';
import { parseBudgetUsd } from '../cycle/budget-meter.ts';
import { formatUsdLimit, parseUsdLimit } from '../spend-posture.ts';

interface SpendCap {
  defaultUsd: number;
  /** What the reader applies for a stored, non-blank text. Infinity is no cap. */
  read(raw: string): number;
  /** The words that mean no cap to this reader. */
  words: string;
  /** False when the reader takes 0 for the default. */
  zero: boolean;
  /** 0 is this reader's word for no cap. */
  zeroIsNoCap?: true;
}

const orDefault = (n: number, ok: boolean, defaultUsd: number): number => Number.isFinite(n) && ok ? n : defaultUsd;
const isOff = (raw: string): boolean => ['off', 'unlimited', 'none'].includes(raw.trim().toLowerCase());

/** cycle/budget-meter.ts parseBudgetUsd. */
const budget = (defaultUsd: number): SpendCap => ({ defaultUsd, zero: true, words: 'unlimited', read: raw => parseBudgetUsd(raw, defaultUsd) });
/** spend-posture.ts parseUsdLimit. */
const limit = (defaultUsd: number, zero = false): SpendCap => ({ defaultUsd, zero, words: 'off, unlimited or none', read: raw => parseUsdLimit(raw, defaultUsd, { allowZero: zero }) });
/** Readers of their own that take a number and no word. */
const number = (defaultUsd: number, zero = true): SpendCap => ({ defaultUsd, zero, words: '', read: raw => { const n = Number(raw); return orDefault(n, zero ? n >= 0 : n > 0, defaultUsd); } });
/** The same with parseFloat, which reads `0,50` as 0. */
const leadingNumber = (defaultUsd: number, zero = true): SpendCap => ({ defaultUsd, zero, words: '', read: raw => { const n = parseFloat(raw); return orDefault(n, zero ? n >= 0 : n > 0, defaultUsd); } });
const orOff = (cap: SpendCap): SpendCap => ({ ...cap, words: 'off, unlimited or none', read: raw => isOff(raw) ? Infinity : cap.read(raw) });

const SPEND_CAPS: Record<string, SpendCap> = {
  'dream.synthesize.budget_usd': budget(5),
  'dream.edge_contradictions.max_usd': budget(1),
  'dream.drift.budget': budget(1),
  'cycle.propose_takes.budget_usd': budget(5),
  'cycle.grade_takes.budget_usd': budget(3),
  'cycle.calibration_profile.budget_usd': budget(0.5),
  'cycle.standing_questions.budget_usd': budget(1),
  'embed.backfill_max_usd': limit(10),
  'embed.backfill_max_usd_per_source_24h': limit(25),
  'embed.max_usd_per_page': limit(2),
  'derive.max_usd_per_page': limit(2),
  'sync.cost_gate_min_usd': limit(0.5, true),
  'cycle.enrich_thin.max_cost_usd': orOff(leadingNumber(1)),
  'cycle.enrich_thin.max_total_cost_usd': orOff(leadingNumber(0.5)),
  // An unreadable daily cap skips the phase; unset is no daily cap.
  'cycle.enrich_thin.max_daily_cost_usd': { ...orOff(leadingNumber(0)), defaultUsd: Infinity },
  'cycle.conversation_facts_backfill.max_cost_usd': leadingNumber(1),
  'cycle.conversation_facts_backfill.max_total_cost_usd': leadingNumber(5),
  'cycle.synthesize_people.max_daily_cost_usd': leadingNumber(0.25),
  'autopilot.auto_drain.max_usd_per_day': leadingNumber(2),
  'takes.bootstrap_budget_usd': leadingNumber(5),
  'search.image_query.daily_budget_usd_per_client': leadingNumber(5, false),
  'cycle.extract_atoms.budget_usd': number(0.3),
  'cycle.skillopt.per_skill_cap_usd': number(0.5, false),
  'cycle.skillopt.brain_wide_cap_usd': number(2, false),
  'autopilot.nightly_quality_probe.max_usd': number(5),
  'dedupe.exa_total_cap_usd': number(25),
  'maintenance.embed_daily_usd': number(1),
  'embedding_image_ocr_max_usd': { defaultUsd: 1, zero: true, zeroIsNoCap: true, words: '', read: raw => { const n = Number(raw); return !Number.isFinite(n) ? 1 : n > 0 ? n : Infinity; } },
};

export const SPEND_CAP_KEYS: readonly string[] = Object.keys(SPEND_CAPS);

const PLAIN_NUMBER = /^\+?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const usd = (n: number): string => n === Infinity ? 'no cap' : `$${formatUsdLimit(n)}`;

/** Whether the reader of `key` applies `raw` as written: a plain amount it keeps, or a word it knows. */
function applies(cap: SpendCap, raw: string): boolean {
  const text = raw.trim();
  const inForce = cap.read(text);
  return PLAIN_NUMBER.test(text) ? inForce === Number(text) || (!!cap.zeroIsNoCap && Number(text) === 0) : inForce === Infinity && isOff(text);
}

const expected = (cap: SpendCap): string =>
  `a plain amount in US dollars such as 0.50${cap.zero ? (cap.zeroIsNoCap ? ' (0 is no cap)' : '') : ' above 0'}${cap.words ? `, or ${cap.words} for no cap` : ''}`;

/** The refusal for a value the reader of `key` would not apply, or null. The value itself is not repeated. */
export function spendCapRefusal(key: string, raw: string): OperationError | null {
  const cap = SPEND_CAPS[key];
  if (!cap || applies(cap, raw)) return null;
  const range = expected(cap);
  return opError('invalid_params', `Invalid ${key}: expected ${range}.`,
    `Set ${key} to ${range}, or unset it to use the default (${usd(cap.defaultUsd)}).`,
    {
      why: `gbrain would read this value as ${usd(cap.read(raw))}. Nothing was written, and the cap set before stays in force.`,
      fix: {
        argv: ['gbrain', 'config', 'set', key, '<VALUE>'],
        inputs: [{ name: 'VALUE', how: `${range[0]!.toUpperCase()}${range.slice(1)}, without a currency sign and with a dot for decimals; ask the user when the intended amount is unclear.` }],
        consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Saves the cap the user meant.', verify: { argv: ['gbrain', 'config', 'get', key] },
      },
    });
}

export interface UnappliedCap { key: string; in_force: string; expected: string }

/** A stored cap its reader does not apply as written, with what is in force instead; null when it is applied or blank. */
export function unappliedSpendCap(key: string, raw: unknown): UnappliedCap | null {
  const cap = SPEND_CAPS[key];
  const text = typeof raw === 'number' ? String(raw) : raw;
  if (!cap || typeof text !== 'string' || text.trim() === '' || applies(cap, text)) return null;
  return { key, in_force: usd(cap.read(text)), expected: expected(cap) };
}

/** `config set`: a cap its reader would not apply is refused before the write, so the one set before stays. */
export function assertSpendCapApplies(key: string, raw: string): void {
  const refusal = spendCapRefusal(key, raw);
  if (refusal) throw refusal;
}

/** `config get`: says on stderr what is in force instead of the stored value. */
export function warnUnappliedSpendCap(key: string, raw: unknown): void {
  const cap = unappliedSpendCap(key, raw);
  if (cap) console.error(`[config] WARN: gbrain cannot apply this value; in force: ${cap.in_force}. Expected ${cap.expected}. Fix: gbrain config set ${key} <amount>`);
}
