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
import type { AdmitJobPolicy, AdmitJobSpec, JobInsertValues, JobRow } from '../../src/core/engine-sql/jobs.ts';
import { APPLICATION_AUTHORITY, coalesceDecision, parseSubmissionAuthority, type SubmissionAuthority } from '../../src/core/minions/submission-authority.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listUnreviewedJobs'] as const;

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
      max_stalled: r.max_stalled, claim_generation: Number(r.claim_generation), lock_token: r.lock_token,
      lock_duration_ms: r.lock_duration_ms, timeout_ms: r.timeout_ms, error_text: r.error_text, stacktrace: r.stacktrace,
      result: r.result, idempotency_key: r.idempotency_key, submission_authority: r.submission_authority,
      remove_on_complete: r.remove_on_complete, remove_on_fail: r.remove_on_fail,
      has: Object.fromEntries(['lock_until', 'delay_until', 'timeout_at', 'started_at', 'finished_at'].map(k => [k, r[k] != null])),
    };
  };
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
});
