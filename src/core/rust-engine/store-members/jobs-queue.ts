/**
 * Minion queue members beyond admission (engine-sql/jobs-queue.ts and the lifecycle in engine-sql/jobs.ts): the claim
 * gate's review read, delayed promotion, the worker's read, claim, renewal, completion and failure, and the delete of a
 * finished job, served from the store's `minion_jobs` rows (rust/docs/store/jobs.md). Timestamps cross the binding as
 * ISO strings and come back as `Date`s, as PGLite returns them.
 */
import { readsBackAsJob, type ClaimJobSpec, type JobRow } from '../../engine-sql/jobs.ts';
import type { CancelJobsSpec, FailedJobError, JobInsightRows, JobInsightSpec, JobSpendTreeSpec, JobStatsRead, LeasePressureFilter, ListJobsFilter, QueueFamilyRow, SpendTreeRow, TtlCancelledCount, WaitingScopeState } from '../../engine-sql/jobs-queue.ts';
import { DREAM_INLINE_PRIVATE_QUEUE_PREFIX } from '../../minions/queue-families.ts';
import { WATCHDOG_SUSPECT_MARK } from '../../minions/watchdog-attribution.ts';
import type { RustEngine } from '../../rust-engine.ts';
import { storeCall, type StoreMember } from './common.ts';
import type { StoreBrain } from '../store.ts';
import { minionJobRow, withDates } from '../store-codec.ts';

const jobRow = (row: JobRow | null | undefined): JobRow | null => (row ? minionJobRow(row) : null);
const call = <T>(member: string, run: () => Promise<T>): Promise<T> => storeCall({ member }, run);

/**
 * The store commits a completion, failure or cancel inside its own call, so the adapter runs that call in an engine
 * transaction and decodes the rows there (engine-sql/jobs.ts `readsBackAsJob`): a row that does not read back as a job
 * rolls the whole change back, as on the SQL engines.
 */
async function readBackInTransaction<T extends JobRow | JobRow[] | null>(engine: RustEngine, member: string, run: (brain: StoreBrain) => Promise<T>): Promise<T> {
  return engine.transaction(async (tx) => {
    const out = await run((await (tx as unknown as RustEngine).storeFor(member)).brain);
    for (const row of Array.isArray(out) ? out : out ? [out] : []) readsBackAsJob(row);
    return out;
  });
}

export const listUnreviewedJobs: StoreMember<[], Array<{ id: number; submission_authority: unknown }>> = (brain) =>
  call('listUnreviewedJobs', () => brain.listUnreviewedJobs());

export const promoteDelayedJobs: StoreMember<[], JobRow[]> = async (brain) =>
  (await call<JobRow[]>('promoteDelayedJobs', () => brain.promoteDelayedJobs())).map(r => jobRow(r)!);

export const hasOverdueWatchdogSuspect: StoreMember<[queue: string, names: readonly string[], waitMs: number], boolean> = async (brain, queue, names, waitMs) => {
  if (names.length === 0) return false;
  return call('hasOverdueWatchdogSuspect', () => brain.hasOverdueWatchdogSuspect({ queue, names: [...names], mark: WATCHDOG_SUSPECT_MARK, waitMs }));
};

export const deleteTerminalJob: StoreMember<[id: number], boolean> = (brain, id) => call('deleteTerminalJob', () => brain.deleteTerminalJob(id));

/**
 * The store orders the cancelled rows by id; the SQL statement returns them in update order. The rows are read back in
 * the engine transaction around the store call (`readBackInTransaction`).
 */
export const cancelJobs = async function cancelJobs(this: RustEngine, _brain: StoreBrain, ids: readonly number[], spec?: CancelJobsSpec): Promise<JobRow[]> {
  if (ids.length === 0) return [];
  const opts = { reason: spec?.reason ?? null, rootStatuses: spec?.rootStatuses ? [...spec.rootStatuses] : null, owner: spec?.owner ?? null };
  return readBackInTransaction(this, 'cancelJobs', async brain =>
    (await call<JobRow[]>('cancelJobs', () => brain.cancelJobs([...ids], opts))).map(r => jobRow(r)!));
};

export const pauseJob: StoreMember<[id: number], JobRow | null> = async (brain, id) => jobRow(await call('pauseJob', () => brain.pauseJob(id)));

export const resumeJob: StoreMember<[id: number], JobRow | null> = async (brain, id) => jobRow(await call('resumeJob', () => brain.resumeJob(id)));

export const getJob: StoreMember<[id: number], JobRow | null> = async (brain, id) => jobRow(await call('getJob', () => brain.getJob(id)));

/** The store marks nothing itself: the adapter names the watchdog mark the SQL claim binds. */
export const claimNextJob: StoreMember<[spec: ClaimJobSpec], JobRow | null> = async (brain, spec) => {
  if (spec.names.length === 0) return null;
  return jobRow(await call('claimNextJob', () => brain.claimNextJob({ ...spec, suspectMark: WATCHDOG_SUSPECT_MARK })));
};

/**
 * An already-aborted signal rejects before the write, as the SQL engines do; a write already
 * sent to the store is not interrupted, as a renewal already sent to the database is not.
 */
export const renewJobLease: StoreMember<[id: number, lockToken: string, lockDurationMs: number, opts?: { signal?: AbortSignal }], boolean> =
  async (brain, id, lockToken, lockDurationMs, opts) => {
    if (opts?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return call('renewJobLease', () => brain.renewJobLease(id, lockToken, lockDurationMs));
  };

export const completeJob = async function completeJob(this: RustEngine, _brain: StoreBrain, id: number, lockToken: string, result?: Record<string, unknown>): Promise<JobRow | null> {
  return readBackInTransaction(this, 'completeJob', async brain => jobRow(await call('completeJob', () => brain.completeJob(id, lockToken, result ?? null))));
};

export const failJob = async function failJob(
  this: RustEngine, _brain: StoreBrain, id: number, lockToken: string, errorText: string, newStatus: 'delayed' | 'failed' | 'dead', backoffMs?: number, result?: Record<string, unknown>,
): Promise<JobRow | null> {
  return readBackInTransaction(this, 'failJob', async brain =>
    jobRow(await call('failJob', () => brain.failJob(id, lockToken, errorText, newStatus, backoffMs ?? null, result ?? null))));
};

/** The store clamps a negative limit or offset to 0; the SQL engines refuse it with these SQLSTATEs, so the adapter does too. */
function refuseNegativePage(filter: ListJobsFilter | undefined): void {
  const bad = (filter?.limit ?? 0) < 0 ? { code: '2201W', message: 'LIMIT must not be negative' }
    : (filter?.offset ?? 0) < 0 ? { code: '2201X', message: 'OFFSET must not be negative' } : null;
  if (bad) throw Object.assign(new Error(bad.message), { code: bad.code });
}

/** Newest first, a created_at tie newest id first, as the SQL statement orders it. */
export const listJobs: StoreMember<[filter?: ListJobsFilter], JobRow[]> = async (brain, filter) => {
  refuseNegativePage(filter);
  return (await call<JobRow[]>('listJobs', () => brain.listJobs(filter ?? null))).map(r => jobRow(r)!);
};

/** The lease timestamps cross the binding as ISO strings and come back as `Date`s, as PGLite returns them. */
export const readJobInsight: StoreMember<[spec: JobInsightSpec], JobInsightRows> = async (brain, spec) => {
  const rows = await call<JobInsightRows>('readJobInsight', () => brain.readJobInsight(spec));
  return { ...rows, locks: rows.locks.map(l => withDates(l, ['acquired_at', 'ttl_expires_at'])) };
};

export const readJobSpendTree: StoreMember<[spec: JobSpendTreeSpec], SpendTreeRow[]> = (brain, spec) =>
  call('readJobSpendTree', () => brain.readJobSpendTree(spec));

/** `readJobStats`: the store's job statistics, by status and name bytewise; `oldest_waiting_seconds` against the store clock. */
export const readJobStats: StoreMember<[since: Date, queue: string], JobStatsRead> = (brain, since, queue) =>
  call('readJobStats', () => brain.readJobStats(since.toISOString(), queue));

/** `readQueueFamilyStats`: the private `dream-inline-*` queues fold into one family; families bytewise. */
export const readQueueFamilyStats: StoreMember<[since: Date], QueueFamilyRow[]> = (brain, since) =>
  call('readQueueFamilyStats', () => brain.readQueueFamilyStats(since.toISOString(), DREAM_INLINE_PRIVATE_QUEUE_PREFIX));

/** `countTtlCancelledByName`: the store counts by name, most first, then by name bytewise. */
export const countTtlCancelledByName: StoreMember<[reasonLike: string, withinSeconds: number], TtlCancelledCount[]> = (brain, reasonLike, withinSeconds) =>
  call('countTtlCancelledByName', () => brain.countTtlCancelledByName(reasonLike, withinSeconds));

/** `readWaitingScopeState`: the target's age in whole minutes against the store clock. */
export const readWaitingScopeState: StoreMember<[spec: { name: string; queue: string; jobId: number }], WaitingScopeState> = (brain, spec) =>
  call('readWaitingScopeState', () => brain.readWaitingScopeState({ name: spec.name, queue: spec.queue, jobId: spec.jobId }));

/** `countLeasePressure`: every given field must match; the window reads the store clock. */
export const countLeasePressure: StoreMember<[filter?: LeasePressureFilter], number> = (brain, filter = {}) =>
  call('countLeasePressure', () => brain.countLeasePressure({ windowMs: filter.windowMs, jobId: filter.jobId, leaseKey: filter.leaseKey }));

/** `countRecentCompletedJobs`: completed `subagent` rows finished inside the window (the store takes the name). */
export const countRecentCompletedJobs: StoreMember<[withinSeconds: number], number> = (brain, withinSeconds) =>
  call('countRecentCompletedJobs', () => brain.countRecentCompletedJobs('subagent', withinSeconds));

/** `listRecentFailedJobErrors`: dead and failed rows updated inside the window, by id. */
export const listRecentFailedJobErrors: StoreMember<[withinSeconds: number], FailedJobError[]> = (brain, withinSeconds) =>
  call('listRecentFailedJobErrors', () => brain.listRecentFailedJobErrors(withinSeconds));
