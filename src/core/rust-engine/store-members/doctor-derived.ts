/**
 * Doctor reads, second set (src/core/engine-sql/doctor-derived.ts), on the Rust engine. This file serves only the
 * 7-day extract rollup read of `extract --explain <kind>`, from the store's day rows (extract_bookkeeping.rs
 * list_extract_rollup_days, which the extract rollup writer adds to; rust/docs/store/extract-bookkeeping.md).
 *
 * Export only BrainEngine members from this file: index.ts spreads the whole module into STORE_MEMBERS.
 */
import type { BrainEngine } from '../../engine.ts';
import type { StoreBrain } from '../store.ts';
import { withEmbeddingColumn } from '../../engine-sql/doctor-derived.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** A stored `extract_rollup_7d` day row as the store returns it. */
interface RollupDayRow {
  kind: string; source_id: string; day: string; cost_usd: number; halt_count: number; eval_fail_count: number; eval_pass_count: number;
  round_completed_count: number; expected_limit_count: number; rollup_write_failures: number; halt_reasons: Record<string, unknown>;
  updated_at_us: number;
}
const DAY_MS = 86_400_000;
/** `CURRENT_DATE` in UTC as days since the epoch. */
const today = (): number => Math.floor(Date.now() / DAY_MS);
/** The day rows of `WHERE day >= CURRENT_DATE - 7`, in the store's (kind, source_id, day) key order. */
async function rollupWindow(brain: StoreBrain, member: string): Promise<RollupDayRow[]> {
  const since = new Date((today() - 7) * DAY_MS).toISOString().slice(0, 10);
  return (await storeCall({ member }, () => brain.listExtractRollupDays(since))) as RollupDayRow[];
}
/** A single-precision value as the SQL engines print it: the shortest decimal that reads back as the same `real`. */
function realText(v: number): number {
  for (let digits = 1; digits <= 9; digits++) {
    const shortest = Number(v.toPrecision(digits));
    if (Math.fround(shortest) === v) return shortest;
  }
  return v;
}
/** `SUM(cost_usd)` over a `real` column: Postgres adds in `real`, so each step rounds to single precision. */
const sumReal = (rows: RollupDayRow[]): number => realText(rows.reduce((acc, r) => Math.fround(acc + Math.fround(r.cost_usd)), 0));
const sumInt = (rows: RollupDayRow[], key: keyof RollupDayRow): number => rows.reduce((acc, r) => acc + Number(r[key]), 0);
const latest = (rows: RollupDayRow[]): string => new Date(Math.floor(Math.max(...rows.map(r => r.updated_at_us)) / 1000)).toISOString();

/** One kind's rollup aggregate: with no row for the kind, SUM and MAX over nothing are null, as the SQL engines answer. */
export const readExtractKindRollup7d: Member<'readExtractKindRollup7d'> = async (brain, kind) => {
  const rows = (await rollupWindow(brain, 'readExtractKindRollup7d')).filter(r => r.kind === kind);
  if (rows.length === 0) {
    return { cost_7d_usd: null, eval_pass_count: null, eval_fail_count: null, halt_count: null, round_completed_count: null, last_updated_at: null };
  }
  return {
    cost_7d_usd: sumReal(rows), eval_pass_count: String(sumInt(rows, 'eval_pass_count')), eval_fail_count: String(sumInt(rows, 'eval_fail_count')),
    halt_count: String(sumInt(rows, 'halt_count')), round_completed_count: String(sumInt(rows, 'round_completed_count')), last_updated_at: latest(rows),
  };
};

/**
 * Held and capped large pages with chunks still waiting, by source, state and reason, from the store's budget ledger,
 * pages and chunks. The column name is checked as the SQL engines check it (`withEmbeddingColumn`); the store keeps one
 * vector per chunk, so it reads whether that vector is there.
 */
export const listBudgetLimitedRows: Member<'listBudgetLimitedRows'> = async (brain, opts) => {
  withEmbeddingColumn('"__COL__"', opts.column);
  return storeCall({ member: 'listBudgetLimitedRows' }, () => brain.listBudgetLimitedRows(opts.sourceId ?? null, opts.signature ?? null));
};

/** Of the same holds (chunks or not), how many were last updated over a day ago, and the oldest update time (ISO text). */
export const readBudgetHoldAge: Member<'readBudgetHoldAge'> = async (brain) =>
  storeCall({ member: 'readBudgetHoldAge' }, () => brain.readBudgetHoldAge());
