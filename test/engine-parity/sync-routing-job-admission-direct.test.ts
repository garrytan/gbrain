/**
 * Contract: a job submission (`MinionQueue.add`, through `BrainEngine.admitJob`) admits the same rows on every engine.
 * The sync paths submit `extract` stale sweeps and sync follow-ups under an idempotency key; a lost submission is lost
 * work. An open key returns the row that holds it, a dead or cancelled key is freed and the job is inserted, a key never
 * returns a row of another key, identical payloads coalesce only where the policy says so, a name over its waiting
 * quota is refused, a source at its waiting cap gets the row already waiting, and a child of a finished parent is
 * refused.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { AdmitJobSpec } from '../../src/core/engine-sql/jobs.ts';
import { computeParamHash, QueueQuotaExceededError } from '../../src/core/minions/admission.ts';
import { decideCoalesce } from '../../src/core/minions/idempotency-coalesce.ts';
import { APPLICATION_AUTHORITY } from '../../src/core/minions/submission-authority.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** Fixture: the job is cancelled, as `gbrain jobs cancel` leaves it. */
async function cancel(engine: BrainEngine, backend: ParityBackend, id: number): Promise<void> {
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('admitJob').brain.cancelJobs([id], { reason: 'fixture', rootStatuses: ['waiting', 'active', 'delayed', 'paused', 'waiting-children'], ownerClientId: null, ownerActor: null });
    return;
  }
  await engine.executeRaw("UPDATE minion_jobs SET status = 'cancelled' WHERE id = $1", [id]);
}

type Admit = Partial<Omit<AdmitJobSpec, 'insert'>> & { insert?: Partial<AdmitJobSpec['insert']> };

/**
 * One submission, the way `MinionQueue.add` makes it: its defaults, the application authority and its coalesce policy.
 * The queue needs the schema version in config, which a parity brain does not hold, so the case admits directly.
 */
async function admit(engine: BrainEngine, name: string, data: Record<string, unknown>, over: Admit = {}) {
  const spec: AdmitJobSpec = {
    insert: {
      name, queue: 'default', status: 'waiting', priority: 0, data, max_attempts: 3, backoff_type: 'exponential', backoff_delay: 1000,
      backoff_jitter: 0.2, delay_until: null, parent_job_id: null, on_child_fail: 'fail_parent', max_children: null, timeout_ms: null,
      lock_duration_ms: null, remove_on_complete: false, remove_on_fail: false, idempotency_key: null, quiet_hours: null, stagger_key: null,
      private_queue_owner_job_id: null, private_queue_owner_token: null, private_queue_lease_until: null,
      submission_authority: APPLICATION_AUTHORITY, spend_authorization: null, max_stalled: null, ...over.insert,
    },
    paramCoalesce: over.paramCoalesce ?? null, quotaMaxWaiting: over.quotaMaxWaiting ?? null, backpressure: over.backpressure ?? null,
    maxSpawnDepth: over.maxSpawnDepth ?? 5,
  };
  const out = await engine.admitJob(spec, { decide: (tx, row) => decideCoalesce(tx, row, APPLICATION_AUTHORITY) });
  return { id: Number(out.row.id), status: String(out.row.status), depth: Number(out.row.depth), key: out.row.idempotency_key as string | null, coalesced: out.coalesced, audit: out.audit ? { queue: out.audit.queue, name: out.audit.name, returned: out.audit.returned_job_id, max_waiting: out.audit.max_waiting, waiting_count: out.audit.waiting_count, param_hash: out.audit.param_hash } : null };
}

/** The ids a case saw, as positions in the order the case created them, so the arms compare by shape and not by serial. */
function shaper(): (id: number) => number {
  const seen: number[] = [];
  return id => { if (!seen.includes(id)) seen.push(id); return seen.indexOf(id); };
}

const refusal = async (run: () => Promise<unknown>): Promise<{ kind: string; message: string }> => {
  try { await run(); return { kind: 'admitted', message: '' }; } catch (error) {
    return { kind: error instanceof QueueQuotaExceededError ? 'quota' : 'error', message: (error as Error).message.replace(/\d+/g, 'N') };
  }
};

parityTest(
  'an idempotency key returns the row that holds it and a freed key inserts again',
  { methods: ['admitJob'], timeout: 60_000 },
  async (engine, backend) => {
    const at = shaper();
    const data = { sourceId: 'acme-example', mode: 'stale' };
    const key = 'extract-stale:acme-example:pin1';
    const first = await admit(engine, 'extract', data, { insert: { idempotency_key: key } });
    const again = await admit(engine, 'extract', data, { insert: { idempotency_key: key } });
    const otherKey = await admit(engine, 'extract', data, { insert: { idempotency_key: `${key}:later` } });
    await cancel(engine, backend, first.id);
    const freed = await admit(engine, 'extract', data, { insert: { idempotency_key: key } });
    const freedAgain = await admit(engine, 'extract', data, { insert: { idempotency_key: key } });
    const result = {
      first: { id: at(first.id), status: first.status, coalesced: first.coalesced, key: first.key },
      again: { id: at(again.id), status: again.status, coalesced: again.coalesced },
      otherKey: { id: at(otherKey.id), coalesced: otherKey.coalesced },
      freed: { id: at(freed.id), status: freed.status, coalesced: freed.coalesced, key: freed.key },
      freedAgain: { id: at(freedAgain.id), coalesced: freedAgain.coalesced },
    };
    expect(result.first).toEqual({ id: 0, status: 'waiting', coalesced: false, key });
    expect(result.again).toEqual({ id: 0, status: 'waiting', coalesced: true });
    expect(result.otherKey).toEqual({ id: 1, coalesced: false });
    expect(result.freed).toEqual({ id: 2, status: 'waiting', coalesced: false, key });
    expect(result.freedAgain).toEqual({ id: 2, coalesced: true });
    return result;
  },
);

parityTest(
  'identical payloads coalesce on their hash, a name over its waiting quota is refused and a source at its cap gets the waiting row',
  { methods: ['admitJob'], timeout: 60_000 },
  async (engine) => {
    const at = shaper();
    const hashed = (data: Record<string, unknown>) => {
      const paramHash = computeParamHash(data);
      return { data: { ...data, __param_hash: paramHash }, spec: { paramCoalesce: { paramHash, maxAgeHours: null } } };
    };
    const stale = hashed({ sourceId: 'acme-example', mode: 'stale' });
    const all = hashed({ sourceId: 'acme-example', mode: 'all' });
    const one = await admit(engine, 'extract', stale.data, stale.spec);
    const same = await admit(engine, 'extract', stale.data, stale.spec);
    const different = await admit(engine, 'extract', all.data, all.spec);
    const unhashed = await admit(engine, 'extract', { sourceId: 'acme-example', mode: 'stale' });
    const capped = await admit(engine, 'sync', { sourceId: 'acme2' }, { backpressure: { sourceId: 'acme2', maxWaiting: 1 } });
    const cappedAgain = await admit(engine, 'sync', { sourceId: 'acme2' }, { backpressure: { sourceId: 'acme2', maxWaiting: 1 } });
    const otherSource = await admit(engine, 'sync', { sourceId: 'acme-example' }, { backpressure: { sourceId: 'acme-example', maxWaiting: 1 } });
    const pendingCapped = await admit(engine, 'sync', { sourceId: 'acme2' }, { backpressure: { sourceId: 'acme2', maxPending: 1 } });
    const quota = await refusal(() => admit(engine, 'extract', { sourceId: 'acme-example', n: 1 }, { quotaMaxWaiting: 3 }));
    const otherName = await refusal(() => admit(engine, 'embed', { n: 1 }, { quotaMaxWaiting: 3 }));
    const audit = (a: { returned: number } | null) => a && { ...a, returned: at(a.returned) };
    const result = {
      one: { id: at(one.id), coalesced: one.coalesced, audit: one.audit },
      same: { id: at(same.id), coalesced: same.coalesced, audit: audit(same.audit) && { ...audit(same.audit)!, param_hash: same.audit!.param_hash === stale.spec.paramCoalesce.paramHash } },
      different: { id: at(different.id), coalesced: different.coalesced },
      unhashed: { id: at(unhashed.id), coalesced: unhashed.coalesced },
      capped: { id: at(capped.id), coalesced: capped.coalesced },
      cappedAgain: { id: at(cappedAgain.id), coalesced: cappedAgain.coalesced, audit: audit(cappedAgain.audit) },
      otherSource: { id: at(otherSource.id), coalesced: otherSource.coalesced },
      pendingCapped: { id: at(pendingCapped.id), coalesced: pendingCapped.coalesced, audit: audit(pendingCapped.audit) },
      quota, otherName: otherName.kind,
    };
    expect(result.same.id).toBe(result.one.id);
    expect(result.same.coalesced).toBe(true);
    expect(result.different.coalesced).toBe(false);
    expect(result.unhashed.coalesced).toBe(false);
    expect(result.cappedAgain.id).toBe(result.capped.id);
    expect(result.cappedAgain.coalesced).toBe(true);
    expect(result.otherSource.coalesced).toBe(false);
    expect(result.quota.kind).toBe('quota');
    expect(result.otherName).toBe('admitted');
    return result;
  },
);

parityTest(
  'a child joins a live parent, counts against its max_children and is refused under a missing or finished parent',
  { methods: ['admitJob'], timeout: 60_000 },
  async (engine, backend) => {
    const at = shaper();
    const parent = await admit(engine, 'extract', { sourceId: 'acme-example' }, { insert: { max_children: 1 } });
    const child = await admit(engine, 'extract', { sourceId: 'acme-example', part: 1 }, { insert: { parent_job_id: parent.id } });
    const overChildren = await refusal(() => admit(engine, 'extract', { sourceId: 'acme-example', part: 2 }, { insert: { parent_job_id: parent.id } }));
    const missingParent = await refusal(() => admit(engine, 'extract', { sourceId: 'acme-example', part: 3 }, { insert: { parent_job_id: 999_999 } }));
    const tooDeep = await refusal(() => admit(engine, 'extract', { sourceId: 'acme-example', part: 4 }, { insert: { parent_job_id: child.id }, maxSpawnDepth: 1 }));
    await cancel(engine, backend, parent.id);
    const underFinished = await refusal(() => admit(engine, 'extract', { sourceId: 'acme-example', part: 5 }, { insert: { parent_job_id: parent.id } }));
    const result = { parent: { id: at(parent.id), status: parent.status, depth: parent.depth }, child: { id: at(child.id), depth: child.depth, status: child.status }, overChildren, missingParent, tooDeep, underFinished };
    expect(result.parent.depth).toBe(0);
    expect(result.child.depth).toBe(1);
    for (const r of [overChildren, missingParent, tooDeep, underFinished]) expect(r.kind).not.toBe('admitted');
    return result;
  },
);
