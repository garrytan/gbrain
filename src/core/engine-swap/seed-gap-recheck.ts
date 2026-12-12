/**
 * The swap's own count of the rows the Rust store has no home for (src/shadow/seed-gaps.ts): every primary table the
 * store's `seedPlan()` does not cover (the `belief_*` ledger among them), every `gap_rows` filter of a not-copied
 * table and every gap column. `seed.json` holds the same count taken at seed time, which goes stale as soon as the
 * primary takes a write. The swap counts again on the primary at the decision; a count it cannot read throws, so the
 * caller refuses instead of reading it as zero.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { SeedPlan } from '../rust-engine/store.ts';
import type { ReadSource } from '../../shadow/read-pool.ts';
import { countSeedGaps } from '../../shadow/seed-gaps.ts';
import { readSharedSkillStateCount, runSeedGapCount } from '../engine-sql/engine-swap.ts';

export interface SeedGapReading {
  /** Every gap by name, zero counts included (countSeedGaps). */
  gaps: Record<string, number>;
  total: number;
  /** When the count was read: the time a reader compares with the last write it knows of. */
  observed_at: string;
}

/** Counts the gaps on the primary now, in one read of `reads`. */
export async function recountSeedGaps(plan: SeedPlan, reads: ReadSource, now: () => Date = () => new Date()): Promise<SeedGapReading> {
  const gaps = await reads.read(async (_, query) => countSeedGaps(plan, query));
  return { gaps, total: Object.values(gaps).reduce((a, b) => a + b, 0), observed_at: now().toISOString() };
}

/** `belief_events 2, retrieval_feedback 1`: the gaps above zero, by name (counts only, never row values). */
export function gapSummary(reading: SeedGapReading): string {
  return Object.entries(reading.gaps).filter(([, n]) => n > 0).map(([name, n]) => `${name} ${n}`).join(', ');
}

/** A short hash of a seed plan: the plan side records the one it counted with, and the run compares it with the store's behind the fence. */
export function seedPlanDigest(plan: SeedPlan): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 16);
}

/** The one-time loss `shared_skill_state` carries (seed/not_copied.rs): named by the plan when the primary holds that row. */
export const SHARED_SKILL_TOKEN_LOSS = 'Named loss: shared-skill catalog view tokens and cursors issued before the swap stop working once, as after a restore: the Rust store makes its own token secret and derives its serving epoch from the brain id.';

/**
 * The plan's `seed` block (docs/guides/engine-swap.md "The plan"): seed completion, the gap count and the named losses
 * the seed brings. Report only: plan_hash binds criterion 1's state, never this block.
 */
export interface SwapSeedBlock {
  completion: { seed_id: string | null; finished_at: string | null };
  gaps: {
    /** `fresh`: counted on the primary by this plan. `seed`: the fresh count failed, so these are the seed's numbers (stale) and criterion 1 is missing. */
    source: 'fresh' | 'seed';
    total: number | null;
    by_gap: Record<string, number>;
    observed_at: string | null;
    /** The digest of the seed plan the fresh count used (seedPlanDigest); the run refuses when the store's differs. */
    plan_digest?: string;
    fresh_error?: string;
  };
  named_losses: string[];
}

/** The fresh count for the plan: reads the seed plan without a store (Pool#seedPlan) and counts on the primary. Throws when either fails. */
export type GapEvidenceReader = (engine: BrainEngine) => Promise<SeedGapReading & { plan_digest: string }>;

export async function freshGapEvidence(engine: BrainEngine, readPlan: () => Promise<SeedPlan>, now: () => Date = () => new Date()): Promise<SeedGapReading & { plan_digest: string }> {
  const plan = await readPlan();
  const gaps = await countSeedGaps(plan, (sql, params) => runSeedGapCount(engine, sql, params));
  return { gaps, total: Object.values(gaps).reduce((a, b) => a + b, 0), observed_at: now().toISOString(), plan_digest: seedPlanDigest(plan) };
}

/** True when the primary holds a `shared_skill_state` row; a primary without the table holds none. A read that fails otherwise names the loss (it may apply). */
export async function holdsSharedSkillState(engine: BrainEngine): Promise<boolean> {
  try {
    return Number((await readSharedSkillStateCount(engine)) ?? 0) > 0;
  } catch (error) { // capability-refusal-ok: the swap plan reads a Postgres or PGLite primary; any failure other than a missing table names the loss (true), never a quiet empty answer
    return !/shared_skill_state.*does not exist|relation .* does not exist/i.test(String((error as Error)?.message ?? error));
  }
}

const errorText = (error: unknown): string => {
  const e = error as { code?: unknown; message?: unknown } | null;
  return `${typeof e?.code === 'string' ? `${e.code}: ` : ''}${String(e?.message ?? error)}`.slice(0, 300);
};

/** Builds the `seed` block. `seed` is the status document's seed block (seed time); a failed fresh count keeps its numbers, marked `seed`. */
export async function seedBlock(engine: BrainEngine, seed: { seed_id?: string | null; finished_at?: string | null; unseeded_gap_rows_total?: number | null } | undefined, read: GapEvidenceReader | undefined): Promise<SwapSeedBlock> {
  const completion = { seed_id: seed?.seed_id ?? null, finished_at: seed?.finished_at ?? null };
  let gaps: SwapSeedBlock['gaps'];
  try {
    if (!read) throw new Error('no fresh gap count is wired for this caller');
    const fresh = await read(engine);
    gaps = { source: 'fresh', total: fresh.total, by_gap: Object.fromEntries(Object.entries(fresh.gaps).filter(([, n]) => n > 0)), observed_at: fresh.observed_at, plan_digest: fresh.plan_digest };
  } catch (error) {
    const total = seed?.unseeded_gap_rows_total;
    gaps = { source: 'seed', total: typeof total === 'number' ? total : null, by_gap: {}, observed_at: completion.finished_at, fresh_error: errorText(error) };
  }
  return { completion, gaps, named_losses: (await holdsSharedSkillState(engine)) ? [SHARED_SKILL_TOKEN_LOSS] : [] };
}

/**
 * The status criterion 1 judges: the seed's gap number is replaced by this plan's own count, so the verdict, the
 * criterion's text, the plan hash and the `seed` block all read one piece of evidence. A fresh count stands in for the
 * seed's number; a count that failed (or was never wired) removes the number, so criterion 1 is `missing`, never a pass on a
 * number that may be stale. A status without a seed record is returned as it is (no seed has finished: still `missing`).
 */
export function statusWithFreshGaps<S extends { seed?: { unseeded_gap_rows_total?: number } }>(status: S | null, block: SwapSeedBlock): S | null {
  if (!status?.seed) return status;
  const { unseeded_gap_rows_total: _stale, ...rest } = status.seed;
  return { ...status, seed: block.gaps.source === 'fresh' && block.gaps.total !== null ? { ...rest, unseeded_gap_rows_total: block.gaps.total } : rest };
}
