/**
 * The queue engine members (engine-sql/jobs-queue.ts, the lifecycle in engine-sql/jobs.ts) and queue-health reads (engine-sql/jobs-health.ts) for a
 * hand-built fake engine.
 *
 * Hermetic queue, worker, doctor and supervisor tests script a fake `executeRaw`. Since these statements moved into
 * engine members, the queue and the checks call `engine.listUnreviewedJobs()`, `engine.claimNextJob()`,
 * `engine.readQueueHealthSignals()` and the rest; this adds each member the fake does not define, running the shared statement on the fake itself, as PGLite and
 * Postgres do, so the fake still sees the same SQL text.
 */
import * as jobsQueue from '../../src/core/engine-sql/jobs-queue.ts';
import * as jobs from '../../src/core/engine-sql/jobs.ts';
import * as jobsHealth from '../../src/core/engine-sql/jobs-health.ts';

const QUEUE_MEMBERS = ['listUnreviewedJobs', 'promoteDelayedJobs', 'hasOverdueWatchdogSuspect', 'deleteTerminalJob', 'pauseJob', 'resumeJob', 'listJobs', 'readJobInsight', 'readJobSpendTree', 'readJobStats', 'readQueueFamilyStats', 'countTtlCancelledByName', 'readWaitingScopeState', 'countLeasePressure', 'countRecentCompletedJobs', 'listRecentFailedJobErrors'] as const satisfies ReadonlyArray<keyof typeof jobsQueue>;
/** Queue members that run in the fake's transaction when it has one. */
const QUEUE_TRANSACTION_MEMBERS = ['cancelJobs'] as const satisfies ReadonlyArray<keyof typeof jobsQueue>;

/** The worker's job lifecycle (engine-sql/jobs.ts); completion and failure run in the fake's transaction when it has one. */
const LIFECYCLE_MEMBERS = ['getJob', 'claimNextJob', 'renewJobLease'] as const satisfies ReadonlyArray<keyof typeof jobs>;
const TRANSACTION_MEMBERS = ['completeJob', 'failJob'] as const satisfies ReadonlyArray<keyof typeof jobs>;

const HEALTH_MEMBERS = [
  'readQueueHealthSignals', 'listWaitingByQueue', 'readQueueDivergence', 'listQueueWedgeCounts', 'listPrivateQueueHealth',
  'readWedgeSignals', 'readOldestWaitingAge', 'listStuckActiveJobsByName',
] as const satisfies ReadonlyArray<keyof typeof jobsHealth>;

/** `member` bound to `fake`, run inside the fake's transaction when it has one. */
function inTransaction(fake: object, member: (tx: unknown, ...args: unknown[]) => unknown) {
  const transaction = (fake as Record<string, unknown>).transaction as ((run: (tx: unknown) => unknown) => unknown) | undefined;
  return (...args: unknown[]) => (typeof transaction === 'function'
    ? transaction.call(fake, (tx: unknown) => member(tx, ...args))
    : member(fake, ...args));
}

/** `fake` with every queue and queue-health member it lacks, each running the shared statement on `fake`. */
export function withQueueMembers<T extends object>(fake: T): T {
  const target = fake as Record<string, unknown>;
  for (const name of QUEUE_MEMBERS) {
    if (name in target) continue;
    const member = jobsQueue[name] as (tx: unknown, ...args: unknown[]) => unknown;
    target[name] = (...args: unknown[]) => member(fake, ...args);
  }
  for (const name of QUEUE_TRANSACTION_MEMBERS) {
    if (!(name in target)) target[name] = inTransaction(fake, jobsQueue[name] as (tx: unknown, ...args: unknown[]) => unknown);
  }
  for (const name of LIFECYCLE_MEMBERS) {
    if (name in target) continue;
    const member = jobs[name] as (tx: unknown, ...args: unknown[]) => unknown;
    target[name] = (...args: unknown[]) => member(fake, ...args);
  }
  for (const name of TRANSACTION_MEMBERS) {
    if (!(name in target)) target[name] = inTransaction(fake, jobs[name] as (tx: unknown, ...args: unknown[]) => unknown);
  }
  for (const name of HEALTH_MEMBERS) {
    if (name in target) continue;
    const member = jobsHealth[name] as (tx: unknown, ...args: unknown[]) => unknown;
    target[name] = (...args: unknown[]) => member(fake, ...args);
  }
  return fake;
}
