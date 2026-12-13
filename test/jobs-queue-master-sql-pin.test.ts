/**
 * The queue lane's moved statements send the main branch's SQL text and parameter list.
 *
 * Every statement the lane moved out of minions/queue.ts, minions/job-insight.ts, minions/queue-families.ts,
 * minions/submission-authority.ts and commands/jobs/stats.ts into engine-sql/jobs.ts and engine-sql/jobs-queue.ts is
 * run here against a recorder and compared byte for byte with a verbatim copy of the main-branch builder at 1e6fb5f1df
 * (test/helpers/jobs-queue-main-branch-sql.ts), parameters included (`undefined` where the main branch passed none).
 * The claim statement has its own pin in test/engine-parity/jobs-queue.test.ts.
 *
 * A difference the lane keeps on purpose is applied to the main-branch text by one named entry of KEPT, with its
 * reason; any other byte that differs fails. The held statements (the stall, timeout, wall-clock and waiting-TTL sweeps,
 * deferJob and retryJob) were not moved and are not pinned.
 */
import { describe, expect, test } from 'bun:test';
import * as jobs from '../src/core/engine-sql/jobs.ts';
import * as queue from '../src/core/engine-sql/jobs-queue.ts';
import { TTL_REASON_PREFIX } from '../src/core/minions/admission.ts';
import { WATCHDOG_SUSPECT_MARK } from '../src/core/minions/watchdog-attribution.ts';
import * as main from './helpers/jobs-queue-main-branch-sql.ts';

type Sent = main.SentStatement;

/** Records each statement as sent (parameters as passed) and answers it with the next queued row list. */
function recorder(rows: unknown[][] = []) {
  const calls: Sent[] = [];
  const answer = async (text: string, params?: unknown[]) => { calls.push({ text, params }); return rows.shift() ?? []; };
  const exec = { executeRaw: answer, executeRawDirect: answer } as never;
  return { exec, calls };
}

/** A job row that reads back as a job. */
function jobRow(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    name: 'work', queue: 'default', status: 'completed', priority: 0, data: {}, max_attempts: 3, attempts_made: 1, attempts_started: 1,
    backoff_type: 'exponential', backoff_delay: 1000, backoff_jitter: 0.2, stalled_counter: 0, max_stalled: 1, parent_job_id: null,
    on_child_fail: 'fail_parent', submission_authority: { version: 1, kind: 'application' }, ...fields,
  };
}

/**
 * The differences the lane keeps on purpose, applied to the main-branch text. Each ORDER BY orders rows the main
 * branch left to the engine; the 3-engine tie case named beside it in test/engine-parity/jobs-queue.test.ts goes red
 * when that ORDER BY is removed, so PGLite, Postgres and the Rust store return the same order.
 */
const KEPT = {
  /** Ties: 'listUnreviewedJobs and readJobInsight keep id order after an update rewrites the earlier rows'. */
  unreviewedById: (t: string) => `${t}\n      ORDER BY id`,
  /** Jobs created at the same instant list newest id first (ead51a5ecc). */
  listTieById: (t: string) => t.replace('ORDER BY created_at DESC', 'ORDER BY created_at DESC, id DESC'),
  /**
   * Ties: 'listUnreviewedJobs and readJobInsight keep id order after an update rewrites the earlier rows' (meta and
   * ahead) and 'readJobInsight reads the submitter, queue position, slot holders, live children and live leases of the
   * described jobs' (meta).
   */
  insightById: (t: string) => `${t} ORDER BY j.id`,
  /** Ties: 'readJobInsight lists live leases by id bytewise, whatever order they were taken in'. */
  insightLocksById: (t: string) => `${t} ORDER BY l.id COLLATE "C"`,
  /** Ties: 'readJobSpendTree lists the spend of several described jobs by job id, descendants before the job itself'. */
  spendGroupOrdered: (t: string) => t.replace(/GROUP BY 1, 2$/, 'GROUP BY 1, 2 ORDER BY 1, 2'),
  /**
   * Ties: 'getStats keeps by_status, and by_type names of equal total, in bytewise order on every engine' (status,
   * types on equal totals, drained names, waiting depth) and 'readJobStats counts jobs by status, name intake, name
   * outflow, waiting depth, stalled leases and one queue wedge' (status, types).
   */
  statusBytewise: (t: string) => `${t} ORDER BY status COLLATE "C"`,
  typesBytewise: (t: string) => t.replace(/ORDER BY total DESC$/, 'ORDER BY name COLLATE "C"'),
  namesBytewise: (t: string) => t.replace(/GROUP BY name$/, 'GROUP BY name ORDER BY name COLLATE "C"'),
  /** Ties: 'readQueueFamilyStats folds the private queues into one family, bytewise by family, with the window intake'. */
  familiesBytewise: (t: string) => t.replace(/GROUP BY 1 ORDER BY 1$/, `GROUP BY 1 ORDER BY (CASE WHEN queue LIKE 'dream-inline-%' THEN 'dream-inline' ELSE queue END) COLLATE "C"`),
  /** jobs stats side reads (3d56e0e9cd): name ties bytewise, failed rows by id. */
  ttlTieByName: (t: string) => t.replace(/ORDER BY count\(\*\) DESC$/, 'ORDER BY count(*) DESC, name COLLATE "C"'),
  failedById: (t: string) => `${t} ORDER BY id`,
};

const owner = main.sampleOwner();

describe('the worker and operator statements', () => {
  test('listUnreviewedJobs, promoteDelayedJobs, hasOverdueWatchdogSuspect, deleteTerminalJob, pauseJob, resumeJob, getJob and renewJobLease', async () => {
    const { exec, calls } = recorder();
    await queue.listUnreviewedJobs(exec);
    await queue.promoteDelayedJobs(exec);
    await queue.hasOverdueWatchdogSuspect(exec, 'default', ['work', 'other'], 60_000);
    expect(await queue.hasOverdueWatchdogSuspect(exec, 'default', [], 60_000)).toBe(false);
    await queue.deleteTerminalJob(exec, 7);
    await queue.pauseJob(exec, 7);
    await queue.resumeJob(exec, 7);
    await jobs.getJob(exec, 7);
    await jobs.renewJobLease(exec, 7, 'tok', 30_000);
    const unreviewed = main.mainUnreviewedJobs();
    expect(calls).toEqual([
      { ...unreviewed, text: KEPT.unreviewedById(unreviewed.text) },
      main.mainPromoteDelayed(),
      main.mainHasOverdueWatchdogSuspect('default', ['work', 'other'], WATCHDOG_SUSPECT_MARK, 60_000),
      main.mainRemoveJob(7),
      main.mainPauseJob(7),
      main.mainResumeJob(7),
      main.mainGetJob(7),
      main.mainRenewLock(7, 'tok', 30_000),
    ]);
  });

  test('completeJob: a stale token, and a child with tokens that is removed on completion', async () => {
    const stale = recorder([[{ parent_job_id: null }], []]);
    expect(await jobs.completeJob(stale.exec, 7, 'tok', { ok: true })).toBeNull();
    expect(stale.calls).toEqual(main.mainCompleteJob(7, 'tok', { ok: true }, null, null));

    const child = { id: 7, name: 'work', parent_job_id: 5, tokens_input: 3, tokens_output: 2, tokens_cache_read: 1, remove_on_complete: true };
    const { exec, calls } = recorder([[{ parent_job_id: 5 }], [], [jobRow(child)]]);
    await jobs.completeJob(exec, 7, 'tok', { ok: true });
    expect(calls).toEqual(main.mainCompleteJob(7, 'tok', { ok: true }, 5, child));
  });

  test('failJob: a retry, and a terminal child under each on_child_fail policy', async () => {
    const retry = { id: 7, name: 'work', parent_job_id: 5 };
    const r = recorder([[{ parent_job_id: 5 }], [], [jobRow({ ...retry, status: 'delayed' })]]);
    await jobs.failJob(r.exec, 7, 'tok', 'boom', 'delayed', 2000);
    expect(r.calls).toEqual(main.mainFailJob(7, 'tok', 'boom', 'delayed', 2000, undefined, 5, retry));

    for (const [policy, status] of [['fail_parent', 'failed'], ['remove_dep', 'dead'], ['ignore', 'failed'], ['continue', 'dead']] as const) {
      const failed = { id: 7, name: 'work', parent_job_id: 5, on_child_fail: policy, remove_on_fail: true };
      const { exec, calls } = recorder([[{ parent_job_id: 5 }], [], [jobRow({ ...failed, status })]]);
      await jobs.failJob(exec, 7, 'tok', 'boom', status, undefined, { partial: 1 });
      expect({ policy, calls }).toEqual({ policy, calls: main.mainFailJob(7, 'tok', 'boom', status, undefined, { partial: 1 }, 5, failed) });
    }
  });

  test('cancelJobs: reason, root statuses and the owner fence, with the child_done and parent wake of each cancelled child', async () => {
    const cancelled = [{ id: 7, name: 'work', parent_job_id: null }, { id: 8, name: 'work', parent_job_id: 7 }, { id: 9, name: 'leaf', parent_job_id: 8 }];
    const combos: Array<[string, { reason?: string; rootStatuses?: string[]; owner?: typeof owner }]> = [
      ['plain', {}],
      ['reason', { reason: 'operator' }],
      ['rootStatuses', { reason: 'waiting_ttl_expired: waited > 1h', rootStatuses: ['waiting'] }],
      ['owner', { owner }],
      ['everything', { reason: 'operator', rootStatuses: ['waiting', 'active', 'delayed', 'waiting-children', 'paused'], owner }],
    ];
    for (const [label, opts] of combos) {
      const { exec, calls } = recorder([cancelled.map(c => jobRow({ ...c, status: 'cancelled' }))]);
      await queue.cancelJobs(exec, [7], opts);
      expect({ label, calls }).toEqual({ label, calls: main.mainCancelJobs([7], opts, cancelled) });
    }
    const none = recorder();
    expect(await queue.cancelJobs(none.exec, [])).toEqual([]);
    expect(none.calls).toEqual([]);
  });

  test('listJobs: no filter, every filter, one filter and a page', async () => {
    const filters = [{}, { status: 'waiting', queue: 'q', name: 'work', ownerClientId: 'client-1' }, { queue: 'q' }, { name: 'work', limit: 5, offset: 10 }];
    for (const filter of filters) {
      const { exec, calls } = recorder();
      await queue.listJobs(exec, filter);
      const expected = main.mainGetJobs(filter);
      expect({ filter, calls }).toEqual({ filter, calls: [{ ...expected, text: KEPT.listTieById(expected.text) }] });
    }
  });
});

describe('the job insight reads', () => {
  const input = { ids: [7, 8, 9], waitingIds: [7], waitingQueues: ['default', 'other'], parentIds: [8], lockIds: ['cycle:a', 'cycle:b'], holderQueue: 'gbrain-drain-lease' };

  for (const fenced of [false, true]) {
    test(`readJobInsight and readJobSpendTree, ${fenced ? 'owner-fenced' : 'unfenced'}`, async () => {
      const who = fenced ? owner : null;
      const [meta, ahead, holders, children, locks, spend, foreign] = (() => {
        const all = main.mainDescribeJobsReads({ ...input, owner: who });
        return fenced ? all : [...all, undefined];
      })();
      const { exec, calls } = recorder();
      await queue.readJobInsight(exec, {
        jobIds: input.ids, waitingIds: input.waitingIds, waitingQueues: input.waitingQueues, parentIds: input.parentIds,
        lockIds: input.lockIds, holderQueue: input.holderQueue, holderLimit: 500, owner: who,
      });
      await queue.readJobSpendTree(exec, { jobIds: input.ids, owner: who });
      // The spend read is its own member (readJobSpendTree), which describeJobs runs after readJobInsight: on the fenced
      // path the foreign-token read comes before it, where the main branch read spend first.
      const expected: Sent[] = [
        { ...meta!, text: KEPT.insightById(meta!.text) },
        { ...ahead!, text: KEPT.insightById(ahead!.text) },
        holders!,
        children!,
        { ...locks!, text: KEPT.insightLocksById(locks!.text) },
        ...(foreign ? [foreign] : []),
        { ...spend!, text: KEPT.spendGroupOrdered(spend!.text) },
      ];
      expect(calls).toEqual(expected);
    });
  }

  test('readJobInsight refuses a holder limit that is not a whole number', async () => {
    const { exec } = recorder();
    const spec = { jobIds: [7], waitingIds: [7], waitingQueues: ['default'], parentIds: [], lockIds: [], holderQueue: 'h', owner: null };
    for (const holderLimit of [Number.NaN, 1.5, -1, Number.POSITIVE_INFINITY]) {
      await expect(queue.readJobInsight(exec, { ...spec, holderLimit })).rejects.toThrow(RangeError);
    }
  });
});

describe('the jobs stats reads', () => {
  test('readJobStats and readQueueFamilyStats', async () => {
    const since = new Date('2026-12-11T00:00:00.000Z');
    const { exec, calls } = recorder();
    await queue.readJobStats(exec, since, 'default');
    await queue.readQueueFamilyStats(exec, since);
    const [status, types, drained, depth, stalled, wedge] = main.mainGetStats(since.toISOString(), 'default');
    const families = main.mainQueueFamilyStats(since.toISOString());
    expect(calls).toEqual([
      { ...status!, text: KEPT.statusBytewise(status!.text) },
      { ...types!, text: KEPT.typesBytewise(types!.text) },
      { ...drained!, text: KEPT.namesBytewise(drained!.text) },
      { ...depth!, text: KEPT.namesBytewise(depth!.text) },
      stalled!,
      wedge!,
      { ...families, text: KEPT.familiesBytewise(families.text) },
    ]);
  });

  test('the side reads, with the windows `jobs stats` passes', async () => {
    const { exec, calls } = recorder();
    await queue.countTtlCancelledByName(exec, `${TTL_REASON_PREFIX}%`, 24 * 3600);
    await queue.readWaitingScopeState(exec, { name: 'work', queue: 'default', jobId: 7 });
    await queue.countLeasePressure(exec, { windowMs: 3600_000 });
    await queue.countRecentCompletedJobs(exec, 3600);
    await queue.listRecentFailedJobErrors(exec, 24 * 3600);
    const ttl = main.mainTtlCancelledByName(TTL_REASON_PREFIX);
    const failed = main.mainRecentFailedJobErrors();
    expect(calls).toEqual([
      { ...ttl, text: KEPT.ttlTieByName(ttl.text) },
      main.mainWaitingScopeState('work', 'default', 7),
      main.mainLeasePressure(),
      main.mainRecentCompletedSubagents(),
      { ...failed, text: KEPT.failedById(failed.text) },
    ]);
  });

  test('a window that is not a whole number of hours is written in seconds (or milliseconds); a non-numeric one is refused', async () => {
    const { exec, calls } = recorder();
    await queue.listRecentFailedJobErrors(exec, 90);
    await queue.countRecentCompletedJobs(exec, 1.5);
    await queue.countLeasePressure(exec, { windowMs: 250 });
    expect(calls.map(c => c.text.match(/interval '[^']*'/)?.[0])).toEqual(["interval '90 seconds'", "interval '1.5 seconds'", "interval '250 milliseconds'"]);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1e21, 1e-7]) {
      await expect(queue.listRecentFailedJobErrors(exec, bad)).rejects.toThrow(RangeError);
    }
  });
});
