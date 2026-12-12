/**
 * Minion queue members beyond admission (engine-sql/jobs-queue.ts): the claim gate's review read, the sweeps and the
 * worker loop's writes, served from the store's `minion_jobs` rows (rust/docs/store/jobs.md). Timestamps cross the
 * binding as ISO strings and come back as `Date`s, as PGLite returns them.
 */
import { storeCall, type StoreMember } from './common.ts';

const call = <T>(member: string, run: () => Promise<T>): Promise<T> => storeCall({ member }, run);

export const listUnreviewedJobs: StoreMember<[], Array<{ id: number; submission_authority: unknown }>> = (brain) =>
  call('listUnreviewedJobs', () => brain.listUnreviewedJobs());
