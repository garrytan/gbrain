/**
 * BrainEngine parity: the minion queue members a worker and `gbrain jobs smoke` reach the database through, beyond
 * admission (engine-sql/jobs-queue.ts and engine-sql/jobs.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same observable rows on every engine arm (PGLite always; Postgres with
 *    DATABASE_URL; the Rust arm through test/engine-parity/harness.ts): which live jobs the claim gate reviews, which
 *    delayed jobs come due, which job a worker claims and what the claim stamps, that a stale token changes nothing,
 *    and that two workers claiming at once never get the same job.
 *  - Regression: an engine that lets an unreviewed authority past the claim gate, promotes a job early, claims out of
 *    priority or age order, or hands one job to two workers would run work it must not run, or run it twice.
 *  - Why existing coverage misses it: test/minions*.test.ts drive `MinionQueue` on PGLite only and reach these
 *    statements through raw SQL; nothing compares the engines on one scenario, and a Rust engine has no raw SQL.
 *  - Seam: none. Real engines, typed methods only (no executeRaw). Jobs are seeded with `admitJob`. Ids are compared
 *    relative to the case's first job (sequences keep counting across resets on Postgres), and clock readings only as
 *    present or absent. Submissions are 2 ms apart, so the created_at order the claim uses never ties.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached every member (transactions included).
 */
import { afterAll, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { AdmitJobPolicy, AdmitJobSpec, ClaimJobSpec, JobInsertValues, JobRow } from '../../src/core/engine-sql/jobs.ts';
import { NO_JOB_ACTOR } from '../../src/core/minions/types.ts';
import { APPLICATION_AUTHORITY, coalesceDecision, parseSubmissionAuthority, type SubmissionAuthority } from '../../src/core/minions/submission-authority.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = [
  'listUnreviewedJobs', 'promoteDelayedJobs', 'hasOverdueWatchdogSuspect', 'deleteTerminalJob', 'getJob', 'claimNextJob', 'renewJobLease',
  'completeJob', 'failJob', 'cancelJobs', 'pauseJob', 'resumeJob',
] as const;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure (transactions included). */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
  return wrap(engine);
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const OTHER_AUTHORITY = { version: 1, kind: 'remote_generic', principal: { kind: 'oauth_client', id: 'client-a' } } as unknown as SubmissionAuthority;
const CLIENT_B_AUTHORITY = { version: 1, kind: 'remote_generic', principal: { kind: 'oauth_client', id: 'client-b' } } as unknown as SubmissionAuthority;

function values(name: string, extra: Partial<JobInsertValues> = {}): JobInsertValues {
  return {
    name, queue: 'default', status: 'waiting', priority: 0, data: {}, max_attempts: 3, backoff_type: 'exponential',
    backoff_delay: 1000, backoff_jitter: 0.2, delay_until: null, parent_job_id: null, on_child_fail: 'fail_parent',
    max_children: null, timeout_ms: null, lock_duration_ms: null, remove_on_complete: false, remove_on_fail: false,
    idempotency_key: null, quiet_hours: null, stagger_key: null, private_queue_owner_job_id: null,
    private_queue_owner_token: null, private_queue_lease_until: null, submission_authority: APPLICATION_AUTHORITY,
    spend_authorization: null, max_stalled: null, ...extra,
  };
}

/** The queue's policy for a caller holding `authority` (no delegated client). */
function policy(authority: SubmissionAuthority = APPLICATION_AUTHORITY): AdmitJobPolicy {
  return {
    decide: async (_tx, row) => coalesceDecision(row, authority),
    parentAuthorityKind: raw => parseSubmissionAuthority(raw)?.kind ?? null,
  };
}

function admit(engine: BrainEngine, spec: Partial<AdmitJobSpec> & { insert: JobInsertValues }, authority?: SubmissionAuthority) {
  return engine.admitJob({ maxSpawnDepth: 5, ...spec }, policy(authority));
}

async function add(engine: BrainEngine, name: string, extra: Partial<JobInsertValues> = {}): Promise<number> {
  const out = await admit(engine, { insert: values(name, extra) });
  expect(out.coalesced).toBe(false);
  // The claim order breaks priority ties on created_at, which two quick submissions can share on PGLite.
  await Bun.sleep(2);
  return Number(out.row.id);
}

/** A row as the engines must agree on it: ids relative to `base`, clock readings as present or absent. */
function rowView(base: number) {
  const rel = (v: unknown) => (v == null ? null : Number(v) - base);
  return (r: JobRow | null | undefined) => {
    if (!r) return null;
    return {
      id: rel(r.id), name: r.name, queue: r.queue, status: r.status, priority: r.priority, data: r.data, depth: r.depth,
      parent_job_id: rel(r.parent_job_id), on_child_fail: r.on_child_fail, max_children: r.max_children,
      attempts_made: r.attempts_made, attempts_started: Number(r.attempts_started), stalled_counter: r.stalled_counter,
      max_stalled: r.max_stalled, claim_generation: Number(r.claim_generation),
      spend_claim_token: r.spend_claim_token == null ? null : Number(r.spend_claim_token), lock_token: r.lock_token,
      lock_duration_ms: r.lock_duration_ms, timeout_ms: r.timeout_ms, error_text: r.error_text, stacktrace: r.stacktrace,
      result: r.result, idempotency_key: r.idempotency_key, submission_authority: r.submission_authority,
      remove_on_complete: r.remove_on_complete, remove_on_fail: r.remove_on_fail,
      has: Object.fromEntries(['lock_until', 'delay_until', 'timeout_at', 'started_at', 'finished_at'].map(k => [k, r[k] != null])),
    };
  };
}

function claimSpec(token: string, extra: Partial<ClaimJobSpec> = {}): ClaimJobSpec {
  return {
    lockToken: token, lockDurationMs: 30_000, queue: 'default', names: ['work'], handlerTimeouts: {},
    handlerLockDurations: {}, legacySpend: { groupId: '00000000-0000-4000-8000-000000000001', capUsd: 5 }, ...extra,
  };
}

/** The legacy spend record a claim stamps, minus its clock reading. */
function spendView(raw: unknown) {
  const value = typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : raw as Record<string, unknown> | null;
  if (!value) return null;
  const { authorized_at, ...rest } = value;
  return { ...rest, authorized_at: typeof authorized_at === 'string' };
}

const PAST = '2000-01-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';

describe('engine parity: minion queue members', () => {
  parityTest('listUnreviewedJobs returns the live jobs whose authority is not the application authority, by id',
    { methods: ['admitJob', 'listUnreviewedJobs'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const empty = await engine.listUnreviewedJobs();
      const base = await add(engine, 'work');
      await add(engine, 'work', { submission_authority: OTHER_AUTHORITY });
      await add(engine, 'work', { status: 'delayed', delay_until: '2099-01-01T00:00:00.000Z', submission_authority: OTHER_AUTHORITY });
      await add(engine, 'work', { status: 'delayed', delay_until: '2099-01-01T00:00:00.000Z' });
      const rows = await engine.listUnreviewedJobs();
      expect(rows.length).toBe(2);
      return { empty, rows: rows.map(r => ({ id: Number(r.id) - base, submission_authority: r.submission_authority })) };
    });

  parityTest('promoteDelayedJobs moves only the delayed jobs that are due back to waiting',
    { methods: ['admitJob', 'promoteDelayedJobs', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const due = await add(engine, 'work', { status: 'delayed', delay_until: PAST });
      const later = await add(engine, 'work', { status: 'delayed', delay_until: FUTURE });
      const waiting = await add(engine, 'work');
      const view = rowView(due);
      const promoted = (await engine.promoteDelayedJobs()).map(view);
      const again = await engine.promoteDelayedJobs();
      return { promoted, again, due: view(await engine.getJob(due)), later: view(await engine.getJob(later)), waiting: view(await engine.getJob(waiting)) };
    });

  parityTest('hasOverdueWatchdogSuspect is false for unmarked waiting jobs and for no names',
    { methods: ['admitJob', 'hasOverdueWatchdogSuspect'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      await add(engine, 'work');
      return {
        unmarked: await engine.hasOverdueWatchdogSuspect('default', ['work'], 0),
        noNames: await engine.hasOverdueWatchdogSuspect('default', [], 0),
        otherQueue: await engine.hasOverdueWatchdogSuspect('side', ['work'], 0),
      };
    });

  parityTest('deleteTerminalJob deletes a finished job and keeps a live one',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'deleteTerminalJob', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const done = await add(engine, 'work');
      const live = await add(engine, 'work');
      await engine.claimNextJob(claimSpec('w1:a'));
      await engine.completeJob(done, 'w1:a');
      return {
        live: await engine.deleteTerminalJob(live), done: await engine.deleteTerminalJob(done), again: await engine.deleteTerminalJob(done),
        missing: await engine.deleteTerminalJob(done + 1000), liveAfter: (await engine.getJob(live))?.status ?? null, doneAfter: await engine.getJob(done),
      };
    });

  parityTest('getJob reads one row by id and null for a missing id', { methods: ['admitJob', 'getJob'] }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const id = await add(engine, 'work', { data: { a: [1, 'two', { three: true }] } });
    return { row: rowView(id)(await engine.getJob(id)), missing: await engine.getJob(id + 1000) };
  });

  parityTest('claimNextJob takes the highest priority, then the oldest, of the named jobs and stamps the claim',
    { methods: ['admitJob', 'claimNextJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const low = await add(engine, 'work', { priority: 5 });
      await add(engine, 'work', { priority: 1 });
      await add(engine, 'work', { priority: 1 });
      await add(engine, 'skip', { priority: 0 });
      await add(engine, 'work', { priority: 0, queue: 'side' });
      const view = rowView(low);
      const order: unknown[] = [];
      for (let i = 0; i < 4; i++) order.push(view(await engine.claimNextJob(claimSpec(`w${i}:a`))));
      return {
        order, unnamed: await engine.claimNextJob(claimSpec('w9:a', { names: [] })),
        excluded: await engine.claimNextJob(claimSpec('w9:a', { names: ['skip'], excludeNames: ['skip'] })),
        unsuspected: view(await engine.claimNextJob(claimSpec('w9:a', { names: ['skip'], excludeWatchdogSuspects: true, suspectWaitMs: 60_000 }))),
      };
    });

  parityTest('claimNextJob resolves the lease and timeout from the row, then the handler maps, and stamps the legacy spend fence',
    { methods: ['admitJob', 'claimNextJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const base = await add(engine, 'work', { lock_duration_ms: 6_000, timeout_ms: 9_000 });
      await add(engine, 'mapped');
      await add(engine, 'short');
      await add(engine, 'plain');
      await add(engine, 'enrich', { idempotency_key: 'enrich:page-a', data: { maxCostUsd: 2 } });
      await add(engine, 'subagent', { idempotency_key: 'book-mirror:b' });
      await add(engine, 'subagent', { idempotency_key: 'other:c' });
      const view = rowView(base);
      const take = async (name: string) => {
        const row = await engine.claimNextJob(claimSpec('w1:a', { names: [name], handlerTimeouts: { mapped: 7_000 }, handlerLockDurations: { mapped: 999_999_999, short: 1_000 } }));
        return { row: view(row), spend: spendView(row?.spend_authorization) };
      };
      return { row: await take('work'), mapped: await take('mapped'), short: await take('short'), plain: await take('plain'), enrich: await take('enrich'), mirror: await take('subagent'), unrelated: await take('subagent') };
    });

  parityTest('renewJobLease renews only an active job its token holds',
    { methods: ['admitJob', 'claimNextJob', 'renewJobLease', 'completeJob', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const id = await add(engine, 'work');
      const waiting = await engine.renewJobLease(id, 'w1:a', 30_000);
      await engine.claimNextJob(claimSpec('w1:a'));
      const holder = await engine.renewJobLease(id, 'w1:a', 30_000);
      const stranger = await engine.renewJobLease(id, 'w2:a', 30_000);
      const missing = await engine.renewJobLease(id + 1000, 'w1:a', 30_000);
      // An already-aborted renewal rejects before it writes: the lease keeps the deadline it had.
      const before = (await engine.getJob(id))?.lock_until;
      const controller = new AbortController();
      controller.abort();
      const aborted = await engine.renewJobLease(id, 'w1:a', 999_999_999, { signal: controller.signal })
        .then(r => ({ resolved: r }), (e: unknown) => ({ name: (e as Error).name, message: (e as Error).message, abortError: e instanceof DOMException }));
      const leaseKept = String((await engine.getJob(id))?.lock_until) === String(before);
      await engine.completeJob(id, 'w1:a');
      const finished = await engine.renewJobLease(id, 'w1:a', 30_000);
      return { waiting, holder, stranger, missing, aborted, leaseKept, finished };
    });

  parityTest('completeJob finishes a held job, wakes the parent after its last child, and deletes a remove_on_complete row',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const parent = await add(engine, 'parent');
      const view = rowView(parent);
      const a = await add(engine, 'work', { parent_job_id: parent });
      const b = await add(engine, 'work', { parent_job_id: parent, remove_on_complete: true });
      await engine.claimNextJob(claimSpec('w1:a'));
      await engine.claimNextJob(claimSpec('w2:a'));
      const stale = await engine.completeJob(a, 'w9:a');
      const first = await engine.completeJob(a, 'w1:a', { ok: 1 });
      const between = view(await engine.getJob(parent));
      const second = await engine.completeJob(b, 'w2:a');
      const twice = await engine.completeJob(a, 'w1:a');
      return { stale: view(stale), first: view(first), between, second: view(second), twice, removed: await engine.getJob(b), parent: view(await engine.getJob(parent)) };
    });

  parityTest('failJob retries delayed, fails or kills a held job and applies on_child_fail to the parent',
    { methods: ['admitJob', 'claimNextJob', 'failJob', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const p1 = await add(engine, 'parent');
      const view = rowView(p1);
      const failing = await add(engine, 'work', { parent_job_id: p1, on_child_fail: 'fail_parent' });
      const p2 = await add(engine, 'parent');
      const removing = await add(engine, 'work', { parent_job_id: p2, on_child_fail: 'remove_dep' });
      const p3 = await add(engine, 'parent');
      const ignoring = await add(engine, 'work', { parent_job_id: p3, on_child_fail: 'ignore', remove_on_fail: true });
      const retrying = await add(engine, 'work');
      for (const w of ['w1', 'w2', 'w3', 'w4']) await engine.claimNextJob(claimSpec(`${w}:a`));
      const stale = await engine.failJob(failing, 'w9:a', 'boom', 'failed');
      const failed = await engine.failJob(failing, 'w1:a', 'boom', 'failed', undefined, { partial: true });
      const removed = await engine.failJob(removing, 'w2:a', 'gone', 'dead');
      const ignored = await engine.failJob(ignoring, 'w3:a', 'meh', 'failed');
      const delayed = await engine.failJob(retrying, 'w4:a', 'later', 'delayed', 60_000);
      const p1Row = await engine.getJob(p1);
      return {
        stale: view(stale), failed: view(failed), removed: view(removed), ignored: view(ignored), delayed: view(delayed),
        p1: { ...view(p1Row), error_text: null }, p1Error: p1Row?.error_text === `child job ${failing} failed: boom`,
        p2: view(await engine.getJob(p2)), removingAfter: view(await engine.getJob(removing)),
        p3: view(await engine.getJob(p3)), ignoringAfter: await engine.getJob(ignoring),
      };
    });

  parityTest('claimNextJob from eight workers at once, while jobs keep arriving, hands each job to exactly one worker',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'getJob'] }, async (raw, backend) => {
      // The engines serialize this differently (row locks with SKIP LOCKED, one writer, or optimistic commits that
      // rerun on a conflict); what must match is the outcome: no job claimed twice, none lost, one claim each.
      const engine = strict(raw, backend);
      const base = await add(engine, 'work');
      for (let i = 1; i < 24; i++) await add(engine, 'work', { priority: i % 3 });
      const total = 32;
      const claimed: number[] = [];
      const refusedCompletes: number[] = [];
      let idlePolls = 0;
      const submitter = (async () => { for (let i = 0; i < total - 24; i++) await add(engine, 'work', { priority: i % 2 }); })();
      const worker = async (w: number) => {
        while (claimed.length < total && idlePolls < 5_000) {
          const row = await engine.claimNextJob(claimSpec(`w${w}:a`));
          if (!row) { idlePolls++; await Bun.sleep(1); continue; }
          const id = Number(row.id);
          claimed.push(id - base);
          if (!(await engine.completeJob(id, `w${w}:a`))) refusedCompletes.push(id - base);
        }
      };
      await Promise.all([submitter, ...Array.from({ length: 8 }, (_, w) => worker(w))]);
      const rows = await Promise.all(Array.from({ length: total }, (_, i) => engine.getJob(base + i)));
      const tally = (list: unknown[]) => Object.fromEntries([...new Set(list.map(String))].sort().map(v => [v, list.filter(x => String(x) === v).length]));
      return {
        claimed: [...claimed].sort((a, b) => a - b),
        twice: claimed.length - new Set(claimed).size,
        refusedCompletes,
        status: tally(rows.map(r => r?.status)),
        claimGeneration: tally(rows.map(r => Number(r?.claim_generation))),
        attemptsStarted: tally(rows.map(r => Number(r?.attempts_started))),
      };
    });
  parityTest('cancelJobs cancels the live roots and their descendants, stamps the reason on roots only, and wakes a parent with no open child',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'cancelJobs', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const root = await add(engine, 'root');
      const view = rowView(root);
      const child = await add(engine, 'kid', { parent_job_id: root });
      const grandchild = await add(engine, 'kid', { parent_job_id: child });
      const unrelated = await add(engine, 'work');
      const parent = await add(engine, 'parent');
      const open = await add(engine, 'open', { parent_job_id: parent });
      await add(engine, 'done', { parent_job_id: parent });
      const doneId = Number((await engine.claimNextJob(claimSpec('w1:a', { names: ['done'] })))?.id);
      await engine.completeJob(doneId, 'w1:a');
      const byId = (rows: JobRow[]) => [...rows].sort((a, b) => Number(a.id) - Number(b.id)).map(view);
      const tree = byId(await engine.cancelJobs([root], { reason: 'operator stop' }));
      const again = await engine.cancelJobs([root, child, grandchild], { reason: 'second' });
      const beforeWake = view(await engine.getJob(parent));
      const woken = byId(await engine.cancelJobs([open]));
      return {
        tree, again, beforeWake, woken, none: await engine.cancelJobs([]), missing: await engine.cancelJobs([root + 1000]),
        unrelated: view(await engine.getJob(unrelated)), parent: view(await engine.getJob(parent)), done: view(await engine.getJob(doneId)),
      };
    });

  parityTest('cancelJobs re-checks the root status, keeps an existing error text without a reason, and fences roots on their owner',
    { methods: ['admitJob', 'claimNextJob', 'failJob', 'cancelJobs', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const waiting = await add(engine, 'work');
      const view = rowView(waiting);
      const active = await add(engine, 'busy');
      const retried = await add(engine, 'retry');
      await engine.claimNextJob(claimSpec('w1:a', { names: ['busy'] }));
      await engine.claimNextJob(claimSpec('w2:a', { names: ['retry'] }));
      await engine.failJob(retried, 'w2:a', 'later', 'delayed', 60_000);
      const byId = (rows: JobRow[]) => [...rows].sort((a, b) => Number(a.id) - Number(b.id)).map(view);
      const fenced = byId(await engine.cancelJobs([waiting, active], { rootStatuses: ['waiting'], reason: 'ttl' }));
      const keptText = byId(await engine.cancelJobs([retried], { reason: null }));
      const ownedA = (await admit(engine, { insert: values('remote', { submission_authority: OTHER_AUTHORITY }) }, OTHER_AUTHORITY)).row.id;
      const ownedB = (await admit(engine, { insert: values('remote', { submission_authority: CLIENT_B_AUTHORITY }) }, CLIENT_B_AUTHORITY)).row.id;
      const stamped = await add(engine, 'legacy', { data: { __owner_client_id: 'client-a' } });
      const ownerA = { principal: { kind: 'oauth_client', id: 'client-a' }, clientId: 'client-a', actor: NO_JOB_ACTOR };
      const owned = byId(await engine.cancelJobs([Number(ownedA), Number(ownedB), stamped], { owner: ownerA }));
      const otherActor = await engine.cancelJobs([Number(ownedB)], { owner: { principal: { kind: 'oauth_client', id: 'client-b' }, clientId: null, actor: ['sys', '', '', ''] } });
      return { fenced, keptText, owned, otherActor, active: view(await engine.getJob(active)), ownedB: view(await engine.getJob(Number(ownedB))) };
    });

  parityTest('pauseJob pauses a waiting, active or delayed job and clears its lock; resumeJob returns only a paused job to waiting',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'pauseJob', 'resumeJob', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const waiting = await add(engine, 'work');
      const view = rowView(waiting);
      const active = await add(engine, 'busy');
      const delayed = await add(engine, 'work', { status: 'delayed', delay_until: FUTURE });
      const done = await add(engine, 'done');
      await engine.claimNextJob(claimSpec('w1:a', { names: ['busy'] }));
      await engine.claimNextJob(claimSpec('w2:a', { names: ['done'] }));
      await engine.completeJob(done, 'w2:a');
      const paused = {
        waiting: view(await engine.pauseJob(waiting)), active: view(await engine.pauseJob(active)), delayed: view(await engine.pauseJob(delayed)),
        done: await engine.pauseJob(done), again: await engine.pauseJob(waiting), missing: await engine.pauseJob(waiting + 1000),
      };
      const resumed = {
        waiting: view(await engine.resumeJob(waiting)), again: await engine.resumeJob(waiting), active: view(await engine.resumeJob(active)),
        done: await engine.resumeJob(done), missing: await engine.resumeJob(waiting + 1000),
      };
      return { paused, resumed, delayed: view(await engine.getJob(delayed)) };
    });
});
