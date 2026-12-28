/**
 * propose-estimate.ts: the minutes (and, with the owner's own hourly rate, dollars) each proposed job could save.
 *
 * Every number is arithmetic the reader can check: units counted from the brain times a published per-signal minutes
 * figure. The figures are labelled assumptions (MINUTES_PER_UNIT), overridable per signal with
 * propose.minutes_per_unit.<signal>. Units have a kind: backlog (things waiting now, cleared once), weekly (an observed
 * rate per complete week) or upcoming (occurrences in the next 7 days). Ranking compares minutes in the next 7 days
 * only, and nothing is summed across jobs, because jobs overlap. Dollars appear only when the owner gave a rate
 * (value.hourly_usd or --hourly-usd); gbrain never assumes one. Nothing here reads a page or calls a provider.
 */
import type { BrainEngine } from '../engine.ts';
import type { ProposeSignal } from './propose-signals.ts';

export type EstimateKind = 'backlog' | 'weekly' | 'upcoming';
export type EstimateHorizon = 'one_time' | 'per_week' | 'next_7_days';
export interface MinutesRow { minutes: number; unit: string; units: string; kind: EstimateKind; basis: string }

/** Minutes an agent saves per unit of each job, as stated assumptions. */
export const MINUTES_PER_UNIT: Record<ProposeSignal, MinutesRow> = {
  owe_reply: { minutes: 3, unit: 'thread', units: 'threads', kind: 'backlog', basis: 'assumed: about 4 minutes to reread a thread and write a reply, less about 1 minute to review a draft' },
  waiting_on_you: { minutes: 4, unit: 'person', units: 'people', kind: 'backlog', basis: 'assumed: about 5 minutes to find what you promised and write the follow-up, less about 1 minute to review it' },
  meeting_prep: { minutes: 8, unit: 'meeting', units: 'meetings', kind: 'upcoming', basis: 'assumed: about 10 minutes to pull notes together before a meeting, less about 2 minutes to read a brief' },
  bulk_senders: { minutes: 0.25, unit: 'thread', units: 'threads', kind: 'weekly', basis: 'assumed: about 15 seconds to open, skim or delete each bulk mail thread that a filter would skip' },
  repeat_question: { minutes: 3, unit: 'repeat', units: 'repeats', kind: 'weekly', basis: 'assumed: about 3 minutes to ask again and reread the answer each time a question comes back' },
  repeat_task: { minutes: 5, unit: 'repeat', units: 'repeats', kind: 'weekly', basis: 'assumed: about 5 minutes to explain and steer a task again each time you start it from scratch' },
  repasted_context: { minutes: 2, unit: 'repeat', units: 'repeats', kind: 'weekly', basis: 'assumed: about 2 minutes to find and paste the same context again each time' },
};

const HORIZON: Record<EstimateKind, EstimateHorizon> = { backlog: 'one_time', weekly: 'per_week', upcoming: 'next_7_days' };
export const HOURLY_USD_MAX = 10_000;
export const MINUTES_PER_UNIT_MAX = 120;
export const HOURLY_USD_KEY = 'value.hourly_usd';
export const SIGNALS_OFF_KEY = 'propose.signals.off';
export const minutesKey = (signal: ProposeSignal) => `propose.minutes_per_unit.${signal}`;

export interface Estimate {
  /** Rounded minutes over the horizon; never summed across jobs. */
  minutes: number;
  horizon: EstimateHorizon;
  kind: EstimateKind;
  units: number;
  /** True when the units are a floor because a detector reached its row cap. */
  at_least: boolean;
  minutes_per_unit: number;
  minutes_source: 'default' | 'config';
  formula: string;
  basis: string;
  usd?: number;
  hourly_usd?: number;
  rate_source?: 'config' | 'flag';
}

export interface EstimateSettings {
  hourlyUsd: number | null;
  rateSource: 'config' | 'flag' | null;
  minutesPerUnit: Partial<Record<ProposeSignal, number>>;
  signalsOff: ProposeSignal[];
  /** Stored values that were out of range or unreadable, so the default stood. */
  ignored: Array<{ key: string; value: string }>;
}

export const EMPTY_SETTINGS: EstimateSettings = { hourlyUsd: null, rateSource: null, minutesPerUnit: {}, signalsOff: [], ignored: [] };

/** Monotonic rounding: below 5 the whole-minute floor (at least 1 when there is anything), from 5 up down to a multiple of 5. */
export function roundMinutes(raw: number): number {
  if (!(raw > 0)) return 0;
  if (raw < 5) return Math.max(1, Math.floor(raw));
  return Math.floor(raw / 5) * 5;
}

export function parseHourlyUsd(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n <= HOURLY_USD_MAX ? n : null;
}

export function parseMinutesPerUnit(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n <= MINUTES_PER_UNIT_MAX ? n : null;
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100));

export function estimateFor(signal: ProposeSignal, units: number, settings: EstimateSettings = EMPTY_SETTINGS, atLeast = false): Estimate {
  const row = MINUTES_PER_UNIT[signal];
  const override = settings.minutesPerUnit[signal];
  const perUnit = override ?? row.minutes;
  const minutes = roundMinutes(units * perUnit);
  const horizon = HORIZON[row.kind];
  const formula = `${atLeast ? 'at least ' : ''}${units} ${units === 1 ? row.unit : row.units} × ${fmt(perUnit)} min`;
  const e: Estimate = {
    minutes, horizon, kind: row.kind, units, at_least: atLeast, minutes_per_unit: perUnit,
    minutes_source: override !== undefined ? 'config' : 'default', formula,
    basis: override !== undefined ? `your setting (${minutesKey(signal)})` : row.basis,
  };
  if (settings.hourlyUsd !== null && minutes > 0) {
    e.usd = Math.floor((minutes / 60) * settings.hourlyUsd);
    e.hourly_usd = settings.hourlyUsd;
    e.rate_source = settings.rateSource ?? 'config';
  }
  return e;
}

/** The ranking key: estimated minutes in the next 7 days (a backlog counts once, a weekly rate one week). */
export const nextWeekMinutes = (e: Estimate) => e.minutes;

/** Human wording of one estimate, e.g. "about 9 min, one-time (3 threads × 3 min; estimate)". */
export function describeEstimate(e: Estimate): string {
  const head = e.horizon === 'one_time' ? `about ${e.minutes} min, one-time` : e.horizon === 'per_week' ? `about ${e.minutes} min a week` : `about ${e.minutes} min over the next 7 days`;
  const money = e.usd !== undefined ? `; ≈ ${e.usd} at your ${fmt(e.hourly_usd!)}/h` : '';
  return `${head} (${e.formula}${money}; estimate)`;
}

/**
 * Read the owner's estimate settings from the database config: the hourly rate, per-signal overrides and signals
 * turned off. A stored value out of range is ignored and listed, never silently used.
 */
export async function readEstimateSettings(engine: BrainEngine, signals: readonly ProposeSignal[], opts: { hourlyUsd?: number | null; noUsd?: boolean } = {}): Promise<EstimateSettings> {
  const s: EstimateSettings = { hourlyUsd: null, rateSource: null, minutesPerUnit: {}, signalsOff: [], ignored: [] };
  const raw = await engine.getConfig(HOURLY_USD_KEY);
  if (opts.hourlyUsd != null) { s.hourlyUsd = opts.hourlyUsd; s.rateSource = 'flag'; }
  else if (raw != null && raw !== '') {
    const rate = parseHourlyUsd(raw);
    if (rate === null) s.ignored.push({ key: HOURLY_USD_KEY, value: String(raw) });
    else { s.hourlyUsd = rate; s.rateSource = 'config'; }
  }
  if (opts.noUsd) { s.hourlyUsd = null; s.rateSource = null; }
  for (const signal of signals) {
    const v = await engine.getConfig(minutesKey(signal));
    if (v == null || v === '') continue;
    const m = parseMinutesPerUnit(v);
    if (m === null) s.ignored.push({ key: minutesKey(signal), value: String(v) });
    else s.minutesPerUnit[signal] = m;
  }
  const off = await engine.getConfig(SIGNALS_OFF_KEY);
  if (off) {
    for (const part of String(off).split(',').map(x => x.trim()).filter(Boolean)) {
      if ((signals as readonly string[]).includes(part)) s.signalsOff.push(part as ProposeSignal);
      else s.ignored.push({ key: SIGNALS_OFF_KEY, value: part });
    }
  }
  return s;
}
