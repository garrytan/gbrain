/**
 * #11032: Reconciles a stale `sync-hold-summary` counter when a source
 * incarnation has zero remaining `sync-hold` rows.
 *
 * Kept in a sibling module so ratchet-capped `sync-holds.ts` stays untouched.
 * Serializes with hold writers through the typed summary lock every hold write
 * takes first (`lockGitHoldSummary`; on Postgres its upsert locks the row), then
 * re-checks for live hold rows of the source's current incarnation inside the
 * same transaction, and only then zeroes every counter (`adjustGitHoldSummary`
 * clamps each at 0). Typed members only, so the Rust engine serves it too.
 */
import type { BrainEngine } from '../engine.ts';
import { GIT_HOLD_SUMMARY_COUNTERS, type GitHoldSummaryWeights } from '../engine-sql/sync-hold-store.ts';

/** A step below any stored counter: the adjustment clamps the result at 0. */
const ZERO_STEP = -2147483647;

/** Returns the summary count it cleared (0 when a hold is live or the count was already 0). */
export async function reconcileEmptyHoldSummary(
  engine: Pick<BrainEngine, 'transaction'>,
  sourceId: string,
  incarnation: string,
): Promise<number> {
  return engine.transaction(async tx => {
    const before = await tx.lockGitHoldSummary(sourceId, incarnation);
    const live = await tx.readGitHoldRecords<{ incarnation?: unknown }>({ sourceIds: [sourceId] });
    if (live.some(({ record }) => String(record.incarnation) === incarnation)) return 0;
    const weights = Object.fromEntries(GIT_HOLD_SUMMARY_COUNTERS.map(name => [name, ZERO_STEP])) as GitHoldSummaryWeights;
    await tx.adjustGitHoldSummary(sourceId, incarnation, ZERO_STEP, weights);
    return before;
  });
}
