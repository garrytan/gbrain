/**
 * The swap's own count of the rows the Rust store has no home for (src/shadow/seed-gaps.ts): every primary table the
 * store's `seedPlan()` does not cover (the `belief_*` ledger among them), every `gap_rows` filter of a not-copied
 * table and every gap column. `seed.json` holds the same count taken at seed time, which goes stale as soon as the
 * primary takes a write. The swap counts again on the primary at the decision; a count it cannot read throws, so the
 * caller refuses instead of reading it as zero.
 */
import type { SeedPlan } from '../rust-engine/store.ts';
import type { ReadSource } from '../../shadow/read-pool.ts';
import { countSeedGaps } from '../../shadow/seed-gaps.ts';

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
