/**
 * #11032: Reconciles a stale `sync-hold-summary` counter when a source
 * incarnation has zero remaining `sync-hold` rows.
 *
 * Kept in a sibling module so ratchet-capped `sync-holds.ts` stays untouched.
 * Serializes with hold writers by locking the summary row with `FOR UPDATE`
 * inside one transaction and then re-checking for live hold rows in a fresh
 * statement (avoiding the READ COMMITTED single-statement snapshot race where
 * a concurrent hold insert would be invisible to an unlocked NOT EXISTS).
 */
import type { BrainEngine } from '../engine.ts';
import { GIT_HOLD_OP, GIT_HOLD_SUMMARY_OP, summaryFingerprint } from './sync-holds.ts';

const SUMMARY_COUNTERS = ['stale', 'images', 'fences', 'concurrent', 'stalled', 'dirty', 'drift'] as const;

export async function reconcileEmptyHoldSummary(
  engine: Pick<BrainEngine, 'transaction'>,
  sourceId: string,
  incarnation: string,
): Promise<number> {
  const fingerprint = summaryFingerprint(sourceId, incarnation);
  const holdPrefix = `${fingerprint}:`;
  const zeroed = SUMMARY_COUNTERS.map(name => `'${name}',0`).join(',');
  const subCounterCols = SUMMARY_COUNTERS.map(name => `COALESCE((completed_keys->0->>'${name}')::int, 0) AS ${name}`).join(', ');
  return engine.transaction(async tx => {
    const [summary] = await tx.executeRaw<Record<string, number | string>>(
      `SELECT COALESCE((completed_keys->0->>'count')::int, 0) AS count, ${subCounterCols}
         FROM op_checkpoints
        WHERE op = $1 AND fingerprint = $2
        FOR UPDATE`,
      [GIT_HOLD_SUMMARY_OP, fingerprint],
    );
    const before = Number(summary?.count ?? 0);
    const subSum = SUMMARY_COUNTERS.reduce((sum, name) => sum + Number(summary?.[name] ?? 0), 0);
    if (before === 0 && subSum === 0) return 0;
    const [liveHold] = await tx.executeRaw<{ one: number }>(
      `SELECT 1 AS one
         FROM op_checkpoints
        WHERE op = $1 AND starts_with(fingerprint, $2)
        LIMIT 1`,
      [GIT_HOLD_OP, holdPrefix],
    );
    if (liveHold) return 0;
    await tx.executeRaw(
      `UPDATE op_checkpoints
          SET completed_keys = jsonb_build_array((completed_keys->0) || jsonb_build_object('count', 0, ${zeroed})),
              updated_at = now()
        WHERE op = $1 AND fingerprint = $2`,
      [GIT_HOLD_SUMMARY_OP, fingerprint],
    );
    return before > 0 ? before : subSum;
  });
}
