/**
 * `gbrain jobs stats` prints the same report on every engine: its text, its `--json` and its `--cluster-errors` output.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on one fixture that shows every conditional line (waiting-TTL cancellations, a backpressure audit
 *    entry, lease-pressure bounces with a completed subagent job, and dead and failed jobs to cluster), `runJobs`
 *    prints byte-equal output on PGLite, Postgres and the Rust engine, and reaches the five typed side reads
 *    (countTtlCancelledByName, readWaitingScopeState, countLeasePressure, countRecentCompletedJobs,
 *    listRecentFailedJobErrors).
 *  - Regression: a side read that goes back to `executeRaw` refuses on Rust; stats.ts catches it as best-effort, so a
 *    Rust brain silently drops its line (the TTL warning, the lease-pressure line, the error clusters) and its
 *    `--json` loses `ttl_cancelled_24h`.
 *  - Why existing coverage misses it: test/engine-parity/jobs-queue.test.ts calls each read directly; the
 *    jobs-stats serial tests run on PGLite only.
 *  - Seam: console.log is captured around `runJobs`, and GBRAIN_AUDIT_DIR points at a fresh directory per arm.
 *    Lease-pressure bounces have no typed writer, so they are seeded with an INSERT on the SQL arms and the store's
 *    insertLeasePressure on the Rust arm (harness-only).
 *  - Out of the comparison, by design: job ids (kept relative to the fixture's first job), the Avg Time durations and
 *    the clock readings in `--json` (kept as their kind). The stats queue holds no waiting job, so the NO WORKER
 *    advice (which names the engine kind) does not print.
 *  - Known limit: the backpressure hint naming an in-flight job needs that job to be older than 15 minutes; the Rust
 *    store clock cannot be moved from JS, so the hint line never prints here. readWaitingScopeState is reached (and
 *    compared through the output) with age 0; its fields are pinned by its own case in jobs-queue.test.ts.
 */
import { afterAll, describe, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { ClaimJobSpec, JobInsertValues } from '../../src/core/engine-sql/jobs.ts';
import { runJobs } from '../../src/commands/jobs.ts';
import { LATEST_VERSION } from '../../src/core/migrate.ts';
import { TTL_REASON_PREFIX } from '../../src/core/minions/admission.ts';
import { logBackpressureCoalesce } from '../../src/core/minions/backpressure-audit.ts';
import { APPLICATION_AUTHORITY, coalesceDecision, parseSubmissionAuthority } from '../../src/core/minions/submission-authority.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const { parityTest, selected } = parityArms(testBackends());
const SIDE_READS = ['countTtlCancelledByName', 'readWaitingScopeState', 'countLeasePressure', 'countRecentCompletedJobs', 'listRecentFailedJobErrors'] as const;
// The side reads are checked once every arm ran (afterAll below), not declared on the case: the report must match
// first, so a stats.ts that never calls them fails on the Rust arm's output rather than on a missing declaration.
const reached = new Set<string>();

/** The engine, with each member call recorded as reached on success. */
function recorded(engine: BrainEngine, backend: string): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (result instanceof Promise) return result.then(done => { reached.add(`${backend}:${prop}`); return done; });
        return result;
      };
    },
  });
}

afterAll(() => {
  for (const backend of selected()) for (const member of SIDE_READS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

function values(name: string): JobInsertValues {
  return {
    name, queue: 'default', status: 'waiting', priority: 0, data: {}, max_attempts: 3, backoff_type: 'exponential',
    backoff_delay: 1000, backoff_jitter: 0.2, delay_until: null, parent_job_id: null, on_child_fail: 'fail_parent',
    max_children: null, timeout_ms: null, lock_duration_ms: null, remove_on_complete: false, remove_on_fail: false,
    idempotency_key: null, quiet_hours: null, stagger_key: null, private_queue_owner_job_id: null,
    private_queue_owner_token: null, private_queue_lease_until: null, submission_authority: APPLICATION_AUTHORITY,
    spend_authorization: null, max_stalled: null,
  };
}

async function add(engine: BrainEngine, name: string): Promise<number> {
  const out = await engine.admitJob({ maxSpawnDepth: 5, insert: values(name) }, {
    decide: async (_tx, row) => coalesceDecision(row, APPLICATION_AUTHORITY),
    parentAuthorityKind: raw => parseSubmissionAuthority(raw)?.kind ?? null,
  });
  await Bun.sleep(2);
  return Number(out.row.id);
}

function claimSpec(token: string, name: string): ClaimJobSpec {
  return {
    lockToken: token, lockDurationMs: 30_000, queue: 'default', names: [name], handlerTimeouts: {},
    handlerLockDurations: {}, legacySpend: { groupId: '00000000-0000-4000-8000-000000000001', capUsd: 5 },
  };
}

/** Claims the job `id` of `name`, waits so its duration is never zero, then finishes it. */
async function finish(engine: BrainEngine, id: number, name: string, how: 'completed' | 'failed' | 'dead', error = ''): Promise<void> {
  expect(Number((await engine.claimNextJob(claimSpec(`w:${id}`, name)))?.id)).toBe(id);
  await Bun.sleep(5);
  if (how === 'completed') expect((await engine.completeJob(id, `w:${id}`))?.status).toBe('completed');
  else expect((await engine.failJob(id, `w:${id}`, error, how, 0))?.status).toBe(how);
}

/** `gbrain jobs <args>` on `engine`: its stdout. An exit throws, so a failing command cannot end the test process. */
async function captureJobs(engine: BrainEngine, args: string[]): Promise<string> {
  const { log, exit } = { log: console.log, exit: process.exit };
  let out = '';
  console.log = (...parts: unknown[]) => { out += parts.map(String).join(' ') + '\n'; };
  process.exit = ((code?: number) => { throw new Error(`jobs ${args.join(' ')} exited ${code}`); }) as never;
  try {
    await runJobs(engine, args);
  } finally {
    console.log = log; process.exit = exit;
  }
  return out;
}

describe('engine parity: gbrain jobs stats', () => {
  parityTest('jobs stats prints the same text, --json and --cluster-errors report on every engine',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'failJob', 'cancelJobs', 'readJobStats'] }, async (raw, backend) => {
      const engine = recorded(raw, backend);
      // The arm reset clears the SQL arms' config rows; record the version initSchema writes, as a migrated brain holds it.
      if (backend !== 'rust') await raw.setConfig('version', String(LATEST_VERSION));
      const auditDir = mkdtempSync(join(tmpdir(), 'gbrain-stats-audit-'));
      try {
        // Waiting-TTL cancellations: two of one name, one of another.
        const base = await add(engine, 'digest');
        const ttl = [base, await add(engine, 'digest'), await add(engine, 'sweep')];
        await engine.cancelJobs(ttl, { reason: `${TTL_REASON_PREFIX}: waited > 24h in queue` });
        // A completed subagent job, and failed and dead jobs to cluster.
        const subagent = await add(engine, 'subagent');
        await finish(engine, subagent, 'subagent', 'completed');
        await finish(engine, await add(engine, 'work'), 'work', 'failed', 'rate limit 429 from provider');
        await finish(engine, await add(engine, 'work'), 'work', 'dead', 'ECONNRESET while reading');
        await finish(engine, await add(engine, 'work'), 'work', 'failed', 'rate limit 429 from provider');
        // Two lease-pressure bounces.
        for (const leaseKey of ['anthropic:messages', 'openai:chat']) {
          const row = { job_id: subagent, lease_key: leaseKey, active_at_bounce: 4, max_concurrent: 4, queue_name: 'default', job_name: 'subagent',
            model: null, provider: null, root_owner_id: null };
          if (backend === 'rust') await (raw as unknown as RustEngine).openStore('getJob').brain.insertLeasePressure(row);
          else await raw.executeRaw(
            `INSERT INTO minion_lease_pressure_log (job_id, lease_key, active_at_bounce, max_concurrent, queue_name, job_name)
             VALUES ($1, $2, $3, $4, $5, $6)`, [row.job_id, row.lease_key, row.active_at_bounce, row.max_concurrent, row.queue_name, row.job_name]);
        }
        await Bun.sleep(5);
        return await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
          // One backpressure coalesce onto the subagent job.
          logBackpressureCoalesce({ queue: 'default', name: 'subagent', pending_count: 1, max_pending: 1, returned_job_id: subagent });
          const text = (out: string) => out
            .replace(/gbrain jobs get (\d+)/g, (_m, id: string) => `gbrain jobs get #${Number(id) - base}`)
            .replace(/ \d+\.\ds$/gm, ' <avg>s');
          const plain = text(await captureJobs(engine, ['stats']));
          const clusters = text(await captureJobs(engine, ['stats', '--cluster-errors']));
          const json = JSON.parse(await captureJobs(engine, ['stats', '--json'])) as Record<string, any>;
          const masked = {
            ...json,
            by_type: (json.by_type as Array<Record<string, unknown>>).map(t => ({ ...t, avg_duration_ms: t.avg_duration_ms === null ? null : typeof t.avg_duration_ms })),
            wedge: {
              ...json.wedge,
              last_completed_at: typeof json.wedge.last_completed_at === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?\+00$/.test(json.wedge.last_completed_at),
              minutes_since_completion: typeof json.wedge.minutes_since_completion,
            },
          };
          expect(plain).toContain('Waiting-TTL cancelled 3 job(s) in the last 24h (digest: 2, sweep: 1)');
          expect(plain).toContain('Backpressure (24h): submissions coalesced onto in-flight jobs — subagent: 1');
          expect(plain).toContain('Lease pressure (1h): 2 bounces (1 subagent job completed, throughput healthy)');
          expect(plain).not.toContain('NO WORKER');
          expect(clusters).toContain('Error clusters (24h):');
          expect(json.ttl_cancelled_24h).toEqual([{ name: 'digest', count: 2 }, { name: 'sweep', count: 1 }]);
          return { plain, clusters, json: masked };
        });
      } finally {
        rmSync(auditDir, { recursive: true, force: true });
      }
    });
});
