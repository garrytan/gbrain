/**
 * C1 carry parity: the probed readiness entries an MCP agent reads in gbrain://capabilities (worker, sync and
 * facts_drain), with waiting jobs in more than one queue and sources that are not bound to a local repository, on every arm (PGLite always;
 * Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract, worker: the entry counts the waiting jobs a worker would run. Postgres counts every waiting job of every
 *    queue; PGLite leaves facts-absorb jobs to the automatic facts drain. Rust has no automatic drain, so it counts as
 *    Postgres does: three waiting jobs (two queues, one of them a facts-absorb job), never the delayed one. No worker
 *    can claim a job on a Rust brain yet (MinionQueue.claim reads with raw SQL), so the Rust entry says so and carries
 *    no fix; PGLite and Postgres keep their master text and fix.
 *  - Contract, sync: an archived source and a source with an empty path are not bound to a local repository, so every
 *    arm reports sync not_applicable. (A bound source is counted in test/c1-carry-fresh-rust-capabilities.test.ts: a
 *    bound source makes the backup probe read the brain's maturity, which refuses on Rust inside master's catch, a
 *    named follow-up this strict harness would count as a caught refusal.)
 *  - Contract, facts_drain: Postgres and Rust run no automatic drain, so both are not_applicable, each with a sentence
 *    true for that engine (the Postgres sentence is master's, byte for byte); PGLite reports its drain backlog.
 *  - Regression: on Rust every probe refused before it ran (countWaitingJobs and the sync count read with raw SQL), so
 *    the agent saw a worker probe_failed and no sync or facts_drain entry.
 *  - Seam: none. Real engines, the typed job admission and the real readiness probes.
 *
 * Strict: a typed `engine_capability_missing` from the probes is a failure, not an accepted Rust refusal.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { AdmitJobSpec } from '../../src/core/engine-sql/jobs.ts';
import { decideCoalesce } from '../../src/core/minions/idempotency-coalesce.ts';
import { APPLICATION_AUTHORITY } from '../../src/core/minions/submission-authority.ts';
import { createReadinessCache, probedReadiness } from '../../src/core/readiness.ts';
import { archiveSource, createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

async function admit(engine: BrainEngine, name: string, queue: string, status: 'waiting' | 'delayed'): Promise<void> {
  const spec: AdmitJobSpec = {
    insert: {
      name, queue, status, priority: 0, data: {}, max_attempts: 3, backoff_type: 'exponential', backoff_delay: 1000,
      backoff_jitter: 0.2, delay_until: status === 'delayed' ? new Date(Date.now() + 3_600_000).toISOString() : null, parent_job_id: null,
      on_child_fail: 'fail_parent', max_children: null, timeout_ms: null, lock_duration_ms: null, remove_on_complete: false,
      remove_on_fail: false, idempotency_key: null, quiet_hours: null, stagger_key: null, private_queue_owner_job_id: null,
      private_queue_owner_token: null, private_queue_lease_until: null, submission_authority: APPLICATION_AUTHORITY,
      spend_authorization: null, max_stalled: null,
    },
    paramCoalesce: null, quotaMaxWaiting: null, backpressure: null, maxSpawnDepth: 5,
  };
  await engine.admitJob(spec, { decide: (tx, row) => decideCoalesce(tx, row, APPLICATION_AUTHORITY) });
}

const WORKER: Record<ParityBackend, Record<string, unknown>> = {
  pglite: { state: 'missing', reason: 'no_worker', fix: 'gbrain jobs work',
    why: '2 job(s) are waiting and no worker is running (PGLite has no background worker; jobs run with --follow or while a worker holds the brain).' },
  postgres: { state: 'missing', reason: 'no_worker', fix: 'gbrain jobs supervisor start',
    why: '3 job(s) are waiting and no worker is running.' },
  rust: { state: 'missing', reason: 'no_worker', fix: null,
    why: '3 job(s) are waiting and no worker is running (a Rust brain cannot run a job worker yet, so they wait).' },
};

const FACTS_DRAIN: Record<ParityBackend, Record<string, unknown>> = {
  pglite: { state: 'degraded', reason: 'no_owner' },
  postgres: { state: 'not_applicable', reason: 'not_applicable',
    why: 'Postgres brains run facts-absorb jobs on the job worker (gbrain jobs supervisor), not the automatic drain.' },
  rust: { state: 'not_applicable', reason: 'not_applicable',
    why: 'Rust brains do not run the automatic facts drain yet; facts wait until the drain runs on Rust.' },
};

parityTest('the worker, sync and facts_drain readiness entries count waiting jobs and unbound sources as each engine runs them', {
  methods: ['admitJob', 'getConfig'], timeout: 60_000,
}, async (engine, backend) => {
  await admit(engine, 'extract', 'default', 'waiting');
  await admit(engine, 'embed', 'c1-other', 'waiting');
  await admit(engine, 'facts-absorb', 'default', 'waiting');
  await admit(engine, 'extract', 'default', 'delayed');
  await createSource(engine, backend, 'widget-co', {}, '/var/tmp/gbrain-c1-widget-co');
  await archiveSource(engine, backend, 'widget-co');
  await createSource(engine, backend, 'fund-a', {}, '');

  const readiness = await probedReadiness(engine, { cache: createReadinessCache() }).catch((error: unknown) => {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`readiness: typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  });
  const entry = (capability: string) => {
    const found = readiness.filter(e => e.capability === capability);
    expect({ capability, count: found.length }).toEqual({ capability, count: 1 });
    return found[0]!;
  };
  const worker = entry('worker');
  expect({ backend, state: worker.state, reason: worker.reason, why: worker.why, fix: worker.fix?.argv?.join(' ') ?? null } as Record<string, unknown>)
    .toEqual({ backend, ...WORKER[backend] });
  const drain = entry('facts_drain');
  expect({ backend, state: drain.state, reason: drain.reason, ...('why' in FACTS_DRAIN[backend] ? { why: drain.why } : {}) } as Record<string, unknown>)
    .toEqual({ backend, ...FACTS_DRAIN[backend] });
  const sync = entry('sync');
  expect({ backend, state: sync.state, reason: sync.reason, why: sync.why }).toEqual({ backend, state: 'not_applicable', reason: 'no_repo_sources',
    why: 'No source is bound to a local repository, so `gbrain sync` has nothing to pull; pages arrive through gbrain writes and imports.' });
  // Every arm gives the same sync entry, and the worker sees waiting jobs on every arm.
  return { sync: { state: sync.state, reason: sync.reason, why: sync.why }, worker: { state: worker.state, reason: worker.reason } };
});
