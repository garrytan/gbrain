/**
 * The queue engine members (engine-sql/jobs-queue.ts) and queue-health reads (engine-sql/jobs-health.ts) for a
 * hand-built fake engine.
 *
 * Hermetic queue, worker, doctor and supervisor tests script a fake `executeRaw`. Since these statements moved into
 * engine members, the queue and the checks call `engine.listUnreviewedJobs()`, `engine.readQueueHealthSignals()` and the
 * rest; this adds each member the fake does not define, running the shared statement on the fake itself, as PGLite and
 * Postgres do, so the fake still sees the same SQL text.
 */
import * as jobsQueue from '../../src/core/engine-sql/jobs-queue.ts';
import * as jobsHealth from '../../src/core/engine-sql/jobs-health.ts';

const QUEUE_MEMBERS = ['listUnreviewedJobs'] as const satisfies ReadonlyArray<keyof typeof jobsQueue>;

const HEALTH_MEMBERS = [
  'readQueueHealthSignals', 'listWaitingByQueue', 'readQueueDivergence', 'listQueueWedgeCounts', 'listPrivateQueueHealth',
  'readWedgeSignals', 'readOldestWaitingAge', 'listStuckActiveJobsByName',
] as const satisfies ReadonlyArray<keyof typeof jobsHealth>;

/** `fake` with every queue and queue-health member it lacks, each running the shared statement on `fake`. */
export function withQueueMembers<T extends object>(fake: T): T {
  const target = fake as Record<string, unknown>;
  for (const name of QUEUE_MEMBERS) {
    if (name in target) continue;
    const member = jobsQueue[name] as (tx: unknown, ...args: unknown[]) => unknown;
    target[name] = (...args: unknown[]) => member(fake, ...args);
  }
  for (const name of HEALTH_MEMBERS) {
    if (name in target) continue;
    const member = jobsHealth[name] as (tx: unknown, ...args: unknown[]) => unknown;
    target[name] = (...args: unknown[]) => member(fake, ...args);
  }
  return fake;
}
