/**
 * BrainEngine parity: the minion queue members a worker and `gbrain jobs smoke` reach the database through, beyond
 * admission (engine-sql/jobs-queue.ts and engine-sql/jobs.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same observable rows on every engine arm (PGLite always; Postgres with
 *    DATABASE_URL; the Rust arm through test/engine-parity/harness.ts): which live jobs the claim gate reviews, which
 *    delayed jobs come due, which job a worker claims and what the claim stamps, that a stale token changes nothing,
 *    and that two workers claiming at once never get the same job. On the SQL arms the claim statement's text and
 *    parameter list equal the main branch's exactly, for every option combination.
 *  - Regression: an engine that lets an unreviewed authority past the claim gate, promotes a job early, claims out of
 *    priority or age order, or hands one job to two workers would run work it must not run, or run it twice. A claim
 *    that numbers its parameters in another order than the main branch (each use bound again) breaks callers that
 *    read the statement's parameters by position (test/wave6-worker-claim-readback.test.ts).
 *  - Why existing coverage misses it: test/minions*.test.ts drive `MinionQueue` on PGLite only and reach these
 *    statements through raw SQL; nothing compares the engines on one scenario, and a Rust engine has no raw SQL.
 *  - Seam: none. Real engines, typed methods only (no executeRaw), with one exception: lease-pressure bounces have no
 *    typed writer, so the countLeasePressure case seeds them with an INSERT on the SQL arms and the store's own
 *    insertLeasePressure on the Rust arm (harness-only); likewise a malformed progress value (UPDATE / updateJobProgress)
 *    and the parent's child_done messages (readChildCompletions) in the decode-refusal cases. The claim-statement case
 *    spies on executeRawDirect on the SQL arms (the statement still runs) to compare its text and parameters. Jobs are seeded with `admitJob`. Ids are compared
 *    relative to the case's first job (sequences keep counting across resets on Postgres), and clock readings only as
 *    present or absent. Submissions are 2 ms apart, so the created_at order the claim uses never ties.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached every member (transactions included).
 */
import { afterAll, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { legacyDefaultClaimSetSql, type AdmitJobPolicy, type AdmitJobSpec, type ClaimJobSpec, type JobInsertValues, type JobRow } from '../../src/core/engine-sql/jobs.ts';
import type { JobInsightSpec } from '../../src/core/engine-sql/jobs-queue.ts';
import { NO_JOB_ACTOR } from '../../src/core/minions/types.ts';
import { APPLICATION_AUTHORITY, coalesceDecision, parseSubmissionAuthority, type SubmissionAuthority } from '../../src/core/minions/submission-authority.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { TTL_REASON_PREFIX } from '../../src/core/minions/admission.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { markedJobSql, unmarkedJobSql, WATCHDOG_SUSPECT_MARK } from '../../src/core/minions/watchdog-attribution.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = [
  'listUnreviewedJobs', 'promoteDelayedJobs', 'hasOverdueWatchdogSuspect', 'deleteTerminalJob', 'getJob', 'claimNextJob', 'renewJobLease',
  'completeJob', 'failJob', 'cancelJobs', 'pauseJob', 'resumeJob', 'listJobs', 'readJobInsight', 'readJobSpendTree', 'readJobStats', 'readQueueFamilyStats',
  'countTtlCancelledByName', 'readWaitingScopeState', 'countLeasePressure', 'countRecentCompletedJobs', 'listRecentFailedJobErrors',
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

/**
 * The claim statement the main branch sends for `spec` (MinionQueue.claim, src/core/minions/queue.ts at 618c4a5766,
 * copied verbatim): the fixed $1..$8 first, then the watchdog mark, the suspect wait and the skipped names, each
 * numbered once in the order it is added and reused wherever the statement names it again.
 */
function mainBranchClaimStatement(spec: ClaimJobSpec): { text: string; params: unknown[] } {
  const opts = spec;
  const excludeNames = opts.excludeNames?.length ? opts.excludeNames : null;
  const params: unknown[] = [spec.lockToken, spec.lockDurationMs, spec.queue, spec.names, spec.handlerTimeouts, spec.handlerLockDurations, spec.legacySpend.groupId, spec.legacySpend.capUsd];
  const param = (value: unknown) => `$${params.push(value)}`;
  const overdueSuspectSql = (mark: string, waitMs: string) => `(${markedJobSql(mark)} AND updated_at <= now() - (${waitMs}::double precision * interval '1 millisecond'))`;
  const mark = opts.excludeWatchdogSuspects || opts.suspectWaitMs !== undefined ? param(WATCHDOG_SUSPECT_MARK) : '';
  const overdue = opts.suspectWaitMs === undefined ? null : overdueSuspectSql(mark, param(opts.suspectWaitMs));
  const suspects = !opts.excludeWatchdogSuspects ? '' : ` AND ${unmarkedJobSql(mark)}${overdue ? ` AND NOT EXISTS (SELECT 1 FROM minion_jobs s WHERE s.queue = $3
           AND s.status = 'waiting' AND s.submission_authority IS NOT NULL AND s.name = ANY($4) AND ${overdue})` : ''}`;
  const names = excludeNames ? ` AND NOT (name = ANY(${param(excludeNames)}))` : '';
  const text = `UPDATE minion_jobs SET
        status = 'active',
        claim_generation = claim_generation + 1,
        ${legacyDefaultClaimSetSql('$7', '$8')},
        lock_token = $1,
        lock_until = now() + ((CASE WHEN COALESCE(lock_duration_ms, ($6::jsonb ->> name)::int) IS NULL THEN $2
                                    ELSE LEAST(GREATEST(COALESCE(lock_duration_ms, ($6::jsonb ->> name)::int), 5000), 3600000) END)::double precision * interval '1 millisecond'),
        lock_duration_ms = CASE WHEN COALESCE(lock_duration_ms, ($6::jsonb ->> name)::int) IS NULL THEN NULL
                                ELSE LEAST(GREATEST(COALESCE(lock_duration_ms, ($6::jsonb ->> name)::int), 5000), 3600000) END,
        timeout_ms = COALESCE(timeout_ms, ($5::jsonb ->> name)::int),
        timeout_at = CASE WHEN COALESCE(timeout_ms, ($5::jsonb ->> name)::int) IS NOT NULL
                          THEN now() + (COALESCE(timeout_ms, ($5::jsonb ->> name)::int)::double precision * interval '1 millisecond')
                          ELSE NULL END,
        attempts_started = attempts_started + 1,
        started_at = COALESCE(started_at, now()),
        updated_at = now()
       WHERE id = (
         SELECT id FROM minion_jobs
         WHERE queue = $3 AND status = 'waiting' AND submission_authority IS NOT NULL AND name = ANY($4)${suspects}${names}
         ORDER BY ${overdue && !opts.excludeWatchdogSuspects ? `${overdue} DESC, ` : ''}priority ASC, created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING *`;
  return { text, params };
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

/** A stored progress value `rowToMinionJob` cannot read back: a JSON string that is not itself JSON. */
const MALFORMED_PROGRESS = '{not json';

/**
 * Sets a held job's progress. Progress has no typed writer, so the SQL arms write it with an UPDATE and the Rust arm
 * with the store's own updateJobProgress (harness-only).
 */
async function setProgress(raw: BrainEngine, backend: string, id: number, lockToken: string, progress: unknown): Promise<void> {
  if (backend === 'rust') {
    expect(await (raw as unknown as RustEngine).openStore('getJob').brain.updateJobProgress(id, lockToken, progress)).toBe(true);
    return;
  }
  await raw.executeRaw('UPDATE minion_jobs SET progress = $3::text::jsonb WHERE id = $1 AND lock_token = $2', [id, lockToken, JSON.stringify(progress)]);
}

/**
 * The child ids of the child_done messages a held parent has. No typed reader exists, so the SQL arms read them through
 * MinionQueue.readChildCompletions and the Rust arm through the store's own readChildCompletions (harness-only).
 */
async function readChildDone(raw: BrainEngine, backend: string, parent: number, lockToken: string): Promise<number[]> {
  const rows: Array<{ child_id: unknown }> = backend === 'rust'
    ? await (raw as unknown as RustEngine).openStore('getJob').brain.readChildCompletions(parent, lockToken, null)
    : await new MinionQueue(raw).readChildCompletions(parent, lockToken);
  return rows.map(r => Number(r.child_id)).sort((a, b) => a - b);
}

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

  parityTest('claimNextJob sends the main branch statement text and parameters, numbered as the main branch numbers them',
    { methods: ['admitJob', 'claimNextJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const base = await add(engine, 'work');
      for (let i = 0; i < 7; i++) await add(engine, 'work');
      const maps = { handlerTimeouts: { work: 7_000 }, handlerLockDurations: { work: 8_000 } };
      const combos: Record<string, Partial<ClaimJobSpec>> = {
        plain: {}, suspects: { excludeWatchdogSuspects: true }, suspectsWaiting: { excludeWatchdogSuspects: true, suspectWaitMs: 60_000 },
        waiting: { suspectWaitMs: 60_000 }, excludeNames: { excludeNames: ['skip'] }, emptyExcludeNames: { excludeNames: [] },
        nullExcludeNames: { excludeNames: null },
        everything: { excludeWatchdogSuspects: true, suspectWaitMs: 60_000, excludeNames: ['skip', 'other'] },
      };
      const view = rowView(base);
      const sent: Array<{ text: string; params: unknown[] }> = [];
      // The SQL arms record the claim statement on the direct pool; the Rust arm has no SQL text and compares the rows.
      const hadOwn = Object.prototype.hasOwnProperty.call(raw, 'executeRawDirect');
      const original = raw.executeRawDirect;
      if (backend !== 'rust') {
        raw.executeRawDirect = (async (sql: string, params?: unknown[], ...rest: unknown[]) => {
          if (sql.includes('claim_generation = claim_generation + 1')) sent.push({ text: sql, params: [...(params ?? [])] });
          return (original as (...a: unknown[]) => Promise<unknown>).call(raw, sql, params, ...rest);
        }) as BrainEngine['executeRawDirect'];
      }
      const claimed: Record<string, unknown> = {};
      try {
        for (const [label, extra] of Object.entries(combos)) claimed[label] = view(await engine.claimNextJob(claimSpec(`w:${label}`, { ...maps, ...extra })));
      } finally {
        if (backend !== 'rust') {
          if (hadOwn) raw.executeRawDirect = original;
          else delete (raw as { executeRawDirect?: unknown }).executeRawDirect;
        }
      }
      if (backend !== 'rust') {
        const expected = Object.entries(combos).map(([label, extra]) => mainBranchClaimStatement(claimSpec(`w:${label}`, { ...maps, ...extra })));
        expect(sent).toEqual(expected);
      }
      return claimed;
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

  parityTest('MinionQueue.completeJob on a row it cannot read back changes nothing: the job stays held, the parent waits, no child_done is posted',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const queue = new MinionQueue(engine);
      const parent = await add(engine, 'parent');
      const view = rowView(parent);
      const child = await add(engine, 'work', { parent_job_id: parent, remove_on_complete: true });
      await engine.claimNextJob(claimSpec('w1:a'));
      await setProgress(raw, backend, child, 'w1:a', MALFORMED_PROGRESS);
      const before = { child: view(await engine.getJob(child)), parent: view(await engine.getJob(parent)) };
      const refused = await queue.completeJob(child, 'w1:a', { ok: 1 }).then(() => 'resolved', () => 'rejected');
      const after = { child: view(await engine.getJob(child)), parent: view(await engine.getJob(parent)) };
      expect(refused).toBe('rejected');
      expect(after).toEqual(before);
      // The same token still completes it once the row reads back, and the parent then holds exactly one child_done.
      await setProgress(raw, backend, child, 'w1:a', { step: 1 });
      const done = await queue.completeJob(child, 'w1:a', { ok: 1 });
      await engine.claimNextJob(claimSpec('p1:a', { names: ['parent'] }));
      const childDone = await readChildDone(raw, backend, parent, 'p1:a');
      return { refused, before, after, done: done?.status ?? null, removed: await engine.getJob(child), childDone: childDone.map(id => id - parent) };
    });

  parityTest('MinionQueue.failJob on a row it cannot read back changes nothing: no delete, no fail_parent, the job stays held',
    { methods: ['admitJob', 'claimNextJob', 'failJob', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const queue = new MinionQueue(engine);
      const parent = await add(engine, 'parent');
      const view = rowView(parent);
      const child = await add(engine, 'work', { parent_job_id: parent, on_child_fail: 'fail_parent', remove_on_fail: true });
      await engine.claimNextJob(claimSpec('w1:a'));
      await setProgress(raw, backend, child, 'w1:a', MALFORMED_PROGRESS);
      const before = { child: view(await engine.getJob(child)), parent: view(await engine.getJob(parent)) };
      const refused = await queue.failJob(child, 'w1:a', 'boom', 'dead').then(() => 'resolved', () => 'rejected');
      const after = { child: view(await engine.getJob(child)), parent: view(await engine.getJob(parent)) };
      expect(refused).toBe('rejected');
      expect(after).toEqual(before);
      // The same token still fails it once the row reads back: the parent fails and the child row goes.
      await setProgress(raw, backend, child, 'w1:a', { step: 1 });
      const failed = await queue.failJob(child, 'w1:a', 'boom', 'dead');
      return { refused, before, after, failed: failed?.status ?? null, removed: await engine.getJob(child), parent: (await engine.getJob(parent))?.status ?? null };
    });

  parityTest('MinionQueue.cancelJobs on a row it cannot read back changes nothing: the job stays held, the parent waits, no child_done is posted',
    { methods: ['admitJob', 'claimNextJob', 'cancelJobs', 'getJob'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const queue = new MinionQueue(engine);
      const parent = await add(engine, 'parent');
      const view = rowView(parent);
      const child = await add(engine, 'work', { parent_job_id: parent });
      await engine.claimNextJob(claimSpec('w1:a'));
      await setProgress(raw, backend, child, 'w1:a', MALFORMED_PROGRESS);
      const before = { child: view(await engine.getJob(child)), parent: view(await engine.getJob(parent)) };
      const refused = await queue.cancelJobs([child], { reason: 'operator stop' }).then(() => 'resolved', () => 'rejected');
      const after = { child: view(await engine.getJob(child)), parent: view(await engine.getJob(parent)) };
      expect(refused).toBe('rejected');
      expect(after).toEqual(before);
      // Once the row reads back the same cancel goes through, wakes the parent, and posts exactly one child_done.
      await setProgress(raw, backend, child, 'w1:a', { step: 1 });
      const cancelled = (await queue.cancelJobs([child], { reason: 'operator stop' })).map(j => j.status);
      await engine.claimNextJob(claimSpec('p1:a', { names: ['parent'] }));
      const childDone = await readChildDone(raw, backend, parent, 'p1:a');
      return { refused, before, after, cancelled, child: view(await engine.getJob(child)), childDone: childDone.map(id => id - parent) };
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

  parityTest('listJobs filters on status, queue, name and the owner stamp, newest first, 50 from offset 0 by default',
    { methods: ['admitJob', 'claimNextJob', 'listJobs'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const first = await add(engine, 'work');
      const view = rowView(first);
      await add(engine, 'work', { queue: 'other' });
      await add(engine, 'busy');
      await add(engine, 'work', { data: { __owner_client_id: 'client-a' } });
      await add(engine, 'sync', { data: { __owner_client_id: 'client-b' } });
      await engine.claimNextJob(claimSpec('w1:a', { names: ['busy'] }));
      const ids = (rows: JobRow[]) => rows.map(r => view(r)?.id);
      // A negative limit or offset is invalid input on every engine, not an empty page.
      const refusal = (filter: { limit?: number; offset?: number }) => engine.listJobs(filter)
        .then(rows => ({ resolved: ids(rows) }), (e: unknown) => ({ code: (e as { code?: string }).code, message: (e as Error).message }));
      return {
        negativeLimit: await refusal({ limit: -1 }),
        negativeOffset: await refusal({ offset: -1 }),
        all: (await engine.listJobs()).map(view),
        empty: ids(await engine.listJobs({})),
        waiting: ids(await engine.listJobs({ status: 'waiting' })),
        active: ids(await engine.listJobs({ status: 'active' })),
        other: ids(await engine.listJobs({ queue: 'other' })),
        named: ids(await engine.listJobs({ name: 'work', queue: 'default' })),
        owned: ids(await engine.listJobs({ ownerClientId: 'client-a' })),
        none: ids(await engine.listJobs({ ownerClientId: 'client-c' })),
        blankFilters: ids(await engine.listJobs({ status: '', queue: '', name: '', ownerClientId: '' })),
        page: ids(await engine.listJobs({ limit: 2, offset: 1 })),
        zero: ids(await engine.listJobs({ limit: 0 })),
      };
    });

  parityTest('listJobs breaks a created_at tie by id, newest first, and pages across the tie',
    { methods: ['admitJob', 'listJobs'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const before = await add(engine, 'work');
      // One transaction: the SQL engines stamp every row with the same transaction-start created_at.
      const tied = await engine.transaction(async tx => {
        const out: number[] = [];
        for (let i = 0; i < 4; i++) out.push(Number((await admit(tx, { insert: values('work') })).row.id));
        return out;
      });
      const after = await add(engine, 'work');
      const rel = (rows: JobRow[]) => rows.map(r => Number(r.id) - before);
      const all = await engine.listJobs();
      const tie = new Set(all.filter(r => tied.includes(Number(r.id))).map(r => new Date(r.created_at as unknown as string).getTime()));
      if (backend !== 'rust') expect(tie.size).toBe(1);
      expect(rel(all)).toEqual([5, 4, 3, 2, 1, 0]);
      return {
        tied: tied.map(id => id - before),
        after: after - before,
        all: rel(all),
        firstPage: rel(await engine.listJobs({ limit: 3 })),
        secondPage: rel(await engine.listJobs({ limit: 3, offset: 3 })),
        insideTie: rel(await engine.listJobs({ limit: 2, offset: 2 })),
      };
    });

  parityTest('readJobInsight reads the submitter, queue position, slot holders, live children and live leases of the described jobs',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'acquireCycleLock', 'readJobInsight'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const labelled = await add(engine, 'work', { data: { __submitter: 'cli:jobs' } });
      const rel = (v: number) => v - labelled;
      const later = await add(engine, 'work');
      const urgent = await add(engine, 'work', { priority: -5 });
      const elsewhere = await add(engine, 'work', { queue: 'other' });
      const busy = await add(engine, 'busy');
      await add(engine, 'beacon', { queue: 'gbrain-drain-lease' });
      const parent = await add(engine, 'parent');
      const open = await add(engine, 'kid', { parent_job_id: parent });
      const done = await add(engine, 'kid-done', { parent_job_id: parent });
      const remote = (await admit(engine, { insert: values('remote', { submission_authority: OTHER_AUTHORITY, data: { __submitter: 'cli:x' } }) }, OTHER_AUTHORITY)).row.id;
      await engine.claimNextJob(claimSpec('w1:a', { names: ['busy'] }));
      await engine.claimNextJob(claimSpec('w2:a', { names: ['beacon'], queue: 'gbrain-drain-lease' }));
      await engine.claimNextJob(claimSpec('w3:a', { names: ['kid-done'] }));
      await engine.completeJob(done, 'w3:a');
      await engine.acquireCycleLock('gbrain-sync:default', { holderPid: 4242, holderHost: 'host-a', acquisitionToken: '00000000-0000-4000-8000-0000000000c1', ttlMinutes: 30, stealGraceSeconds: 0 });
      await engine.acquireCycleLock('gbrain-sync:stale', { holderPid: 4243, holderHost: 'host-b', acquisitionToken: '00000000-0000-4000-8000-0000000000c2', ttlMinutes: -1, stealGraceSeconds: 0 });
      const all = [labelled, later, urgent, elsewhere, busy, parent, open, Number(remote)];
      const spec = (owner: JobInsightSpec['owner']): JobInsightSpec => ({
        jobIds: [...all, labelled + 1000], waitingIds: [labelled, later, urgent, elsewhere], waitingQueues: ['default', 'other', 'gbrain-drain-lease'],
        parentIds: [parent], lockIds: ['gbrain-sync:default', 'gbrain-sync:stale', 'gbrain-sync:none'], holderQueue: 'gbrain-drain-lease', holderLimit: 500, owner,
      });
      const view = async (owner: JobInsightSpec['owner']) => {
        const out = await engine.readJobInsight(spec(owner));
        return {
          meta: out.meta.map(r => ({ ...r, id: rel(r.id) })),
          ahead: out.ahead.map(r => ({ ...r, id: rel(r.id) })),
          holders: out.holders.map(r => ({ ...r, id: rel(r.id) })),
          children: out.children.map(r => ({ ...r, id: rel(r.id), parent_job_id: rel(r.parent_job_id) })),
          locks: out.locks.map(l => ({ ...l, acquired_at: l.acquired_at instanceof Date, ttl_expires_at: l.ttl_expires_at instanceof Date })),
          foreign_tokens: out.foreign_tokens.map(r => ({ ...r, parent_job_id: rel(r.parent_job_id) })),
        };
      };
      const ownerA = { principal: { kind: 'oauth_client', id: 'client-a' }, clientId: 'client-a', actor: NO_JOB_ACTOR };
      const capped = await engine.readJobInsight({ ...spec(null), holderLimit: 0 });
      const nothing = await engine.readJobInsight({ jobIds: [], waitingIds: [], waitingQueues: [], parentIds: [], lockIds: [], holderQueue: 'gbrain-drain-lease', holderLimit: 500, owner: null });
      const [unfenced, fenced] = [await view(null), await view(ownerA)];
      expect({
        ahead: unfenced.ahead, holders: unfenced.holders.map(h => h.id), children: unfenced.children.map(c => c.id),
        locks: unfenced.locks.map(l => [l.id, l.holder_pid, l.beacon, l.holder_owned]), fencedLocks: fenced.locks.map(l => l.holder_owned),
        submitters: unfenced.meta.map(m => m.submitter), fencedOwned: fenced.meta.map(m => m.owned),
      }).toEqual({
        ahead: [{ id: 0, ahead: 1 }, { id: rel(later), ahead: 2 }, { id: rel(urgent), ahead: 0 }, { id: rel(elsewhere), ahead: 0 }],
        holders: [rel(busy)], children: [rel(open)], locks: [['gbrain-sync:default', 4242, null, true]], fencedLocks: [false],
        submitters: ['cli:jobs', null, null, null, null, null, null, null], fencedOwned: [false, false, false, false, false, false, false, true],
      });
      return { unfenced, fenced, cappedHolders: capped.holders.length, nothing };
    });

  parityTest('readJobInsight sums the tokens of completed children another principal owns, for a fenced caller only',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'readJobInsight'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const ownerA = { principal: { kind: 'oauth_client', id: 'client-a' }, clientId: 'client-a', actor: NO_JOB_ACTOR };
      // Local rows carry no principal, so ownership is the `__owner_client_id` stamp (a remote job cannot have descendants).
      const stampA = { __owner_client_id: 'client-a' };
      const root = await add(engine, 'root', { data: stampA });
      const rel = (v: number) => v - root;
      const mine = await add(engine, 'mine', { data: stampA, parent_job_id: root });
      const theirs = await add(engine, 'theirs', { data: { __owner_client_id: 'client-b' }, parent_job_id: mine });
      const live = await add(engine, 'live', { parent_job_id: root });
      for (const [id, name, token] of [[theirs, 'theirs', 'w1:a'], [mine, 'mine', 'w2:a']] as const) {
        await engine.claimNextJob(claimSpec(token, { names: [name] }));
        await engine.completeJob(id, token);
      }
      const spec = (owner: JobInsightSpec['owner']): JobInsightSpec => ({
        jobIds: [root, mine, live], waitingIds: [], waitingQueues: [], parentIds: [], lockIds: [], holderQueue: 'gbrain-drain-lease', holderLimit: 500, owner,
      });
      const tokens = async (owner: JobInsightSpec['owner']) =>
        (await engine.readJobInsight(spec(owner))).foreign_tokens.map(r => ({ ...r, parent_job_id: rel(r.parent_job_id) }));
      const [unfenced, fenced] = [await tokens(null), await tokens(ownerA)];
      expect({ unfenced, fenced }).toEqual({ unfenced: [], fenced: [0, rel(mine)].map(id => ({ parent_job_id: id, i: 0, o: 0, c: 0 })) });
      return { unfenced, fenced, meta: (await engine.readJobInsight(spec(ownerA))).meta.map(r => ({ ...r, id: rel(r.id) })) };
    });

  parityTest('readJobSpendTree has no row for a job tree with no spend reservation, fenced or not',
    { methods: ['admitJob', 'readJobSpendTree'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const root = await add(engine, 'root');
      await add(engine, 'kid', { parent_job_id: root });
      const ownerA = { principal: { kind: 'oauth_client', id: 'client-a' }, clientId: 'client-a', actor: NO_JOB_ACTOR };
      return {
        unfenced: await engine.readJobSpendTree({ jobIds: [root, root + 1000], owner: null }),
        fenced: await engine.readJobSpendTree({ jobIds: [root], owner: ownerA }),
        none: await engine.readJobSpendTree({ jobIds: [], owner: null }),
      };
    });

  // Order ties: each case below stores rows so that the order a database would return them in by itself (table order
  // after an update rewrote a row, hash order, or the database collation) differs from the order the member promises.
  parityTest('listUnreviewedJobs and readJobInsight keep id order after an update rewrites the earlier rows',
    { methods: ['admitJob', 'pauseJob', 'resumeJob', 'listUnreviewedJobs', 'readJobInsight'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const ids: number[] = [];
      for (let i = 0; i < 4; i++) ids.push(await add(engine, 'work', { submission_authority: OTHER_AUTHORITY }));
      // Pausing and resuming rewrites the row, so the first and third jobs now sit after the others in the table.
      for (const id of [ids[0]!, ids[2]!]) {
        expect((await engine.pauseJob(id))?.status).toBe('paused');
        expect((await engine.resumeJob(id))?.status).toBe('waiting');
      }
      const base = ids[0]!;
      const rel = (rows: Array<{ id: number }>) => rows.map(r => Number(r.id) - base);
      const unreviewed = rel(await engine.listUnreviewedJobs());
      const read = await engine.readJobInsight({
        jobIds: [...ids].reverse(), waitingIds: [...ids].reverse(), waitingQueues: [], parentIds: [], lockIds: [], holderQueue: 'gbrain-drain-lease', holderLimit: 500, owner: null,
      });
      const out = { unreviewed, meta: rel(read.meta), ahead: read.ahead.map(r => [Number(r.id) - base, r.ahead]) };
      expect(out).toEqual({ unreviewed: [0, 1, 2, 3], meta: [0, 1, 2, 3], ahead: [[0, 0], [1, 1], [2, 2], [3, 3]] });
      return out;
    });

  parityTest('readJobInsight lists live leases by id bytewise, whatever order they were taken in',
    { methods: ['acquireCycleLock', 'readJobInsight'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const taken = ['gbrain-sync:zeta', 'gbrain-sync:Alpha', 'gbrain-sync:beta', 'gbrain-sync:Gamma'];
      for (const [i, id] of taken.entries()) {
        await engine.acquireCycleLock(id, { holderPid: 4000 + i, holderHost: 'host-a', acquisitionToken: `00000000-0000-4000-8000-00000000010${i}`, ttlMinutes: 30, stealGraceSeconds: 0 });
      }
      const read = await engine.readJobInsight({ jobIds: [], waitingIds: [], waitingQueues: [], parentIds: [], lockIds: [...taken].reverse(), holderQueue: 'gbrain-drain-lease', holderLimit: 500, owner: null });
      const locks = read.locks.map(l => [l.id, l.holder_pid]);
      expect(locks).toEqual([['gbrain-sync:Alpha', 4001], ['gbrain-sync:Gamma', 4003], ['gbrain-sync:beta', 4002], ['gbrain-sync:zeta', 4000]]);
      return locks;
    });

  // The caller keys foreign tokens by job id (job-insight.ts), so their row order is not read; the case sorts it.
  parityTest('readJobInsight sums the foreign tokens of several described jobs, one row per job',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'readJobInsight'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const ownerA = { principal: { kind: 'oauth_client', id: 'client-a' }, clientId: 'client-a', actor: NO_JOB_ACTOR };
      const roots: number[] = [];
      for (let i = 0; i < 6; i++) roots.push(await add(engine, `root-${i}`, { data: { __owner_client_id: 'client-a' } }));
      // Each root gets a completed child another principal owns, added and finished last root first.
      for (const [i, root] of [...roots.entries()].reverse()) {
        const kid = await add(engine, `theirs-${i}`, { data: { __owner_client_id: 'client-b' }, parent_job_id: root });
        expect(Number((await engine.claimNextJob(claimSpec(`w:${i}`, { names: [`theirs-${i}`] })))?.id)).toBe(kid);
        await engine.completeJob(kid, `w:${i}`);
      }
      const read = await engine.readJobInsight({ jobIds: roots, waitingIds: [], waitingQueues: [], parentIds: [], lockIds: [], holderQueue: 'gbrain-drain-lease', holderLimit: 500, owner: ownerA });
      const foreign = read.foreign_tokens.map(r => Number(r.parent_job_id) - roots[0]!).sort((x, y) => x - y);
      expect(foreign).toEqual([0, 1, 2, 3, 4, 5]);
      return foreign;
    });

  parityTest('readJobSpendTree lists the spend of several described jobs by job id, descendants before the job itself',
    { methods: ['admitJob', 'readJobSpendTree'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const roots: number[] = [];
      const kids: number[] = [];
      for (let i = 0; i < 5; i++) roots.push(await add(engine, `root-${i}`));
      for (const root of roots) kids.push(await add(engine, 'kid', { parent_job_id: root }));
      // Spend reservations have no typed writer: the SQL arms INSERT them, the Rust arm uses the store's own
      // insertSpendReservation and settleSpendReservation (harness-only). Seeded last job first.
      let n = 0;
      const reserve = async (jobId: number, settledCents: number | null) => {
        const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
        const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
        if (backend === 'rust') {
          const brain = (raw as unknown as RustEngine).openStore('getJob').brain;
          await brain.insertSpendReservation({ reservation_id: id, client_id: 'client-a', job_id: jobId, estimated_cents: 5, model: 'm', provider: 'p', expires_at: expiresAt, estimate_known: true });
          if (settledCents !== null) await brain.settleSpendReservation(id, settledCents);
          return;
        }
        await raw.executeRaw(
          `INSERT INTO mcp_spend_reservations (reservation_id, client_id, job_id, estimated_cents, actual_cents, model, provider, status, expires_at)
           VALUES ($1, 'client-a', $2, 5, $3, 'm', 'p', $4, $5)`, [id, jobId, settledCents, settledCents === null ? 'pending' : 'settled', expiresAt]);
      };
      for (let i = roots.length - 1; i >= 0; i--) {
        await reserve(kids[i]!, i % 2 === 0 ? 3 : null);
        await reserve(roots[i]!, 7);
      }
      const tree = (await engine.readJobSpendTree({ jobIds: roots, owner: null })).map(r => ({ ...r, root: r.root - roots[0]! }));
      expect(tree.map(r => [r.root, r.self])).toEqual(roots.flatMap((_, i) => [[i, false], [i, true]]));
      return tree;
    });

  /** A queue with every state `jobs stats` counts: waiting, live and expired leases, completed, failed, cancelled, private queues. */
  async function statsFixture(engine: BrainEngine) {
    await add(engine, 'work');
    await add(engine, 'work');
    await add(engine, 'work', { queue: 'other' });
    await add(engine, 'work', { queue: 'Zeta' });
    await add(engine, 'sync', { queue: 'dream-inline-1-aaaa' });
    await add(engine, 'sync', { queue: 'dream-inline-2-bbbb' });
    const live = await add(engine, 'busy');
    expect(Number((await engine.claimNextJob(claimSpec('w1:a', { names: ['busy'] })))?.id)).toBe(live);
    const expired = await add(engine, 'slow');
    expect(Number((await engine.claimNextJob(claimSpec('w2:a', { names: ['slow'], lockDurationMs: 1 })))?.id)).toBe(expired);
    const done = await add(engine, 'done');
    await engine.claimNextJob(claimSpec('w3:a', { names: ['done'] }));
    await Bun.sleep(5);
    expect((await engine.completeJob(done, 'w3:a'))?.status).toBe('completed');
    const flaky = await add(engine, 'flaky');
    await engine.claimNextJob(claimSpec('w4:a', { names: ['flaky'] }));
    // A claim and a failure in the same millisecond give a zero duration on PGLite; the store clock is finer.
    await Bun.sleep(5);
    expect((await engine.failJob(flaky, 'w4:a', 'boom', 'failed'))?.status).toBe('failed');
    const dropped = await add(engine, 'drop');
    await engine.cancelJobs([dropped]);
    await Bun.sleep(5);
  }

  parityTest('readJobStats counts jobs by status, name intake, name outflow, waiting depth, stalled leases and one queue wedge',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'failJob', 'cancelJobs', 'readJobStats'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      await statsFixture(engine);
      // The oldest-wait age and the completion stamp are clock readings: kept as their kind, not their value.
      const view = (read: Awaited<ReturnType<BrainEngine['readJobStats']>>) => ({
        ...read,
        depth: read.depth.map(d => ({ ...d, oldest_waiting_seconds: typeof d.oldest_waiting_seconds === 'number' && d.oldest_waiting_seconds >= 0 })),
        types: read.types.map(t => ({ ...t, avg_duration_ms: t.avg_duration_ms === null ? null : typeof t.avg_duration_ms === 'number' && t.avg_duration_ms > 0 })),
        wedge: { ...read.wedge, last_completed: read.wedge.last_completed === null ? null : /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?\+00$/.test(read.wedge.last_completed) },
      });
      const all = view(await engine.readJobStats(new Date(0), 'default'));
      expect(all.by_status).toEqual([
        { status: 'active', count: 2 }, { status: 'cancelled', count: 1 }, { status: 'completed', count: 1 }, { status: 'failed', count: 1 }, { status: 'waiting', count: 6 },
      ]);
      expect(all.stalled).toBe(1);
      expect(all.wedge).toEqual({ active_healthy: 1, waiting: 2, last_completed: true });
      return {
        all,
        future: view(await engine.readJobStats(new Date(Date.now() + 86_400_000), 'other')),
        privateQueue: view(await engine.readJobStats(new Date(0), 'dream-inline-1-aaaa')).wedge,
      };
    });

  parityTest('readQueueFamilyStats folds the private queues into one family, bytewise by family, with the window intake',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'failJob', 'cancelJobs', 'readQueueFamilyStats'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      await statsFixture(engine);
      const all = await engine.readQueueFamilyStats(new Date(0));
      expect(all.map(r => r.queue)).toEqual(['Zeta', 'default', 'dream-inline', 'other']);
      return { all, future: await engine.readQueueFamilyStats(new Date(Date.now() + 86_400_000)) };
    });

  parityTest('getStats keeps by_status, and by_type names of equal total, in bytewise order on every engine',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'readJobStats', 'readQueueFamilyStats'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      // Before the window: names that only wait (depth only) and names that only finish inside it (outflow only).
      for (const name of ['golf', 'Foxtrot', 'echo', 'Delta']) await add(engine, name);
      const finishing: Array<[number, string]> = [];
      for (const name of ['uniform', 'Tango', 'sierra', 'Romeo']) {
        const id = await add(engine, name);
        expect(Number((await engine.claimNextJob(claimSpec(`w:${name}`, { names: [name] })))?.id)).toBe(id);
        finishing.push([id, name]);
      }
      await Bun.sleep(20);
      const since = new Date();
      await Bun.sleep(20);
      for (const [id, name] of finishing) expect((await engine.completeJob(id, `w:${name}`))?.status).toBe('completed');
      // Inside the window: one name with two jobs, then four names of one job each (a tie on total).
      for (const name of ['november', 'Mike', 'lima', 'Kilo', 'Oscar', 'Oscar']) await add(engine, name);
      const stats = await new MinionQueue(engine).getStats({ since });
      const read = await engine.readJobStats(since, 'default');
      const out = {
        by_status: Object.keys(stats.by_status),
        by_type: stats.by_type.map(t => [t.name, t.total]),
        types: read.types.map(t => t.name), drained: read.drained.map(t => t.name), depth: read.depth.map(t => t.name),
      };
      expect(out).toEqual({
        by_status: ['completed', 'waiting'],
        by_type: [['Oscar', 2], ['Kilo', 1], ['Mike', 1], ['lima', 1], ['november', 1],
          ['Romeo', 0], ['Tango', 0], ['sierra', 0], ['uniform', 0], ['Delta', 0], ['Foxtrot', 0], ['echo', 0], ['golf', 0]],
        types: ['Kilo', 'Mike', 'Oscar', 'lima', 'november'],
        drained: ['Romeo', 'Tango', 'sierra', 'uniform'],
        depth: ['Delta', 'Foxtrot', 'Kilo', 'Mike', 'Oscar', 'echo', 'golf', 'lima', 'november'],
      });
      return out;
    });

  // The `jobs stats` side reads.
  parityTest('countTtlCancelledByName counts the waiting-TTL cancellations in the window by name, most first, ties by name',
    { methods: ['admitJob', 'cancelJobs', 'countTtlCancelledByName'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const ttl = { reason: `${TTL_REASON_PREFIX}: waited past 24h` };
      const ids: Record<string, number[]> = { beta: [], alpha: [], gamma: [], other: [] };
      for (const name of ['beta', 'beta', 'alpha', 'alpha', 'gamma', 'other']) ids[name]!.push(await add(engine, name));
      await engine.cancelJobs([...ids.beta!, ...ids.alpha!, ...ids.gamma!], ttl);
      await engine.cancelJobs(ids.other!, { reason: 'operator cancel' });
      await add(engine, 'beta');
      await Bun.sleep(5);
      const all = await engine.countTtlCancelledByName(`${TTL_REASON_PREFIX}%`, 86_400);
      expect(all).toEqual([{ name: 'alpha', count: 2 }, { name: 'beta', count: 2 }, { name: 'gamma', count: 1 }]);
      return {
        all,
        operator: await engine.countTtlCancelledByName('operator%', 86_400),
        none: await engine.countTtlCancelledByName('nothing%', 86_400),
        empty: await engine.countTtlCancelledByName(`${TTL_REASON_PREFIX}%`, 0),
      };
    });

  parityTest('readWaitingScopeState counts the waiting jobs in the returned job\'s scope and names it while its lease is live',
    { methods: ['admitJob', 'claimNextJob', 'readWaitingScopeState'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const target = await add(engine, 'work', { data: { sourceId: 's1' } });
      expect(Number((await engine.claimNextJob(claimSpec('w1:a')))?.id)).toBe(target);
      await add(engine, 'work', { data: { sourceId: 's1' } });
      await add(engine, 'work', { data: { source_id: 's1' } });
      await add(engine, 'work', { data: { sourceId: 's2' } });
      await add(engine, 'work');
      await add(engine, 'work', { queue: 'other', data: { sourceId: 's1' } });
      const idle = await add(engine, 'solo');
      await add(engine, 'solo');
      const view = (s: Awaited<ReturnType<BrainEngine['readWaitingScopeState']>>) => ({ ...s, live_id: s.live_id == null ? null : s.live_id - target });
      const live = view(await engine.readWaitingScopeState({ name: 'work', queue: 'default', jobId: target }));
      expect(live).toEqual({ waiting: 2, live_id: 0, age_min: 0 });
      return {
        live,
        waitingTarget: view(await engine.readWaitingScopeState({ name: 'solo', queue: 'default', jobId: idle })),
        otherName: view(await engine.readWaitingScopeState({ name: 'solo', queue: 'default', jobId: target })),
        otherQueue: view(await engine.readWaitingScopeState({ name: 'work', queue: 'other', jobId: target })),
        missing: view(await engine.readWaitingScopeState({ name: 'work', queue: 'default', jobId: target + 1000 })),
      };
    });

  parityTest('countLeasePressure counts the bounces that match every given field',
    { methods: ['admitJob', 'countLeasePressure'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const a = await add(engine, 'subagent');
      const b = await add(engine, 'subagent');
      const bounces: Array<[number, string]> = [[a, 'anthropic:messages'], [a, 'openai:chat'], [b, 'anthropic:messages']];
      for (const [jobId, leaseKey] of bounces) {
        const row = { job_id: jobId, lease_key: leaseKey, active_at_bounce: 4, max_concurrent: 4, queue_name: 'default', job_name: 'subagent',
          model: null, provider: null, root_owner_id: null };
        if (backend === 'rust') await (raw as unknown as RustEngine).openStore('getJob').brain.insertLeasePressure(row);
        else await raw.executeRaw(
          `INSERT INTO minion_lease_pressure_log (job_id, lease_key, active_at_bounce, max_concurrent, queue_name, job_name)
           VALUES ($1, $2, $3, $4, $5, $6)`, [row.job_id, row.lease_key, row.active_at_bounce, row.max_concurrent, row.queue_name, row.job_name]);
      }
      await Bun.sleep(5);
      const counts = {
        all: await engine.countLeasePressure(),
        open: await engine.countLeasePressure({}),
        hour: await engine.countLeasePressure({ windowMs: 3_600_000 }),
        none: await engine.countLeasePressure({ windowMs: 0 }),
        jobA: await engine.countLeasePressure({ jobId: a }),
        key: await engine.countLeasePressure({ leaseKey: 'anthropic:messages' }),
        both: await engine.countLeasePressure({ jobId: a, leaseKey: 'anthropic:messages', windowMs: 3_600_000 }),
        nobody: await engine.countLeasePressure({ jobId: b + 1000 }),
      };
      expect(counts).toEqual({ all: 3, open: 3, hour: 3, none: 0, jobA: 2, key: 2, both: 1, nobody: 0 });
      return counts;
    });

  parityTest('countRecentCompletedJobs counts the subagent jobs that completed in the window, and no other name',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'failJob', 'countRecentCompletedJobs'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const finish = async (name: string, how: 'completed' | 'failed') => {
        const id = await add(engine, name);
        expect(Number((await engine.claimNextJob(claimSpec(`w:${id}`, { names: [name] })))?.id)).toBe(id);
        if (how === 'completed') await engine.completeJob(id, `w:${id}`);
        else await engine.failJob(id, `w:${id}`, 'boom', 'failed');
      };
      await finish('subagent', 'completed');
      await finish('subagent', 'completed');
      await finish('subagent', 'failed');
      await finish('other', 'completed');
      await add(engine, 'subagent');
      await Bun.sleep(5);
      const counts = {
        hour: await engine.countRecentCompletedJobs(3600),
        empty: await engine.countRecentCompletedJobs(0),
      };
      expect(counts).toEqual({ hour: 2, empty: 0 });
      return counts;
    });

  parityTest('listRecentFailedJobErrors lists the dead and failed jobs updated in the window with their error text, by id',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'failJob', 'listRecentFailedJobErrors'] }, async (raw, backend) => {
      const engine = strict(raw, backend);
      const ids: number[] = [];
      for (const [status, error] of [['dead', 'rate limit 429'], ['completed', ''], ['failed', 'timeout after 30s'], ['delayed', 'retry me'], ['failed', 'ECONNRESET']] as const) {
        const id = await add(engine, 'work');
        ids.push(id);
        expect(Number((await engine.claimNextJob(claimSpec(`w:${id}`)))?.id)).toBe(id);
        if (status === 'completed') await engine.completeJob(id, `w:${id}`);
        else await engine.failJob(id, `w:${id}`, error, status, 0);
      }
      await Bun.sleep(5);
      const base = ids[0]!;
      const all = (await engine.listRecentFailedJobErrors(86_400)).map(r => ({ ...r, id: r.id - base }));
      expect(all.map(r => r.id)).toEqual([0, 2, 4]);
      return { all, empty: await engine.listRecentFailedJobErrors(0) };
    });
});
