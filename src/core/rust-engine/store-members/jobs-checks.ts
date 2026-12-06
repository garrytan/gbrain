/**
 * The queue reads the doctor checks and the dream breaker make (engine-sql/jobs-checks.ts): stalled embed-backfill
 * sources, how the brain-wide maintenance job and its dream children died, facts-absorb jobs that are still dead,
 * legacy submission authority, queued spend, build-skew stacktrace lines, dead dream submissions and the dead-write
 * retry's facts-absorb rows. The store keeps the rows (rust/docs/store/jobs-checks.md); the rows it returns carry
 * `finished_at` as ISO text, which these members turn into the `Date`s PGLite returns.
 */
import type { DeadDreamSubmissionSpec } from '../../engine-sql/jobs-checks.ts';
import { storeCall, type StoreMember } from './common.ts';

const call = <T>(member: string, run: () => Promise<T>): Promise<T> => storeCall({ member }, run);

/**
 * A reset time crosses as the ISO text `Date#toISOString` gives (the store reads that one form; the dream breaker's
 * reset file already holds it), so a time written another way is normalized here first.
 */
export const countDeadDreamSubmissionRows: StoreMember<[spec: DeadDreamSubmissionSpec], Array<{ base_key: string; dead_submissions: number; last_dead_at: string }>> = (brain, spec) => {
  const resets = Object.fromEntries(Object.entries(spec.resets).map(([key, at]) => {
    const ms = Date.parse(at);
    return [key, Number.isFinite(ms) ? new Date(ms).toISOString() : at];
  }));
  return call('countDeadDreamSubmissionRows', () => brain.countDeadDreamSubmissionRows({ ...spec, resets }));
};
