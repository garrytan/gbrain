/**
 * Contract: finding the live tokens a name or id picks out, setting a token's read floor and reading one job by id answer
 * the same on every engine. A revoked token is not found, a name shared by several tokens finds all of them by id, a
 * floor outside the six tiers is refused with the SQLSTATE and constraint the SQL engines raise, and a job id that does
 * not exist reads as null.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { AdmitJobSpec } from '../../src/core/engine-sql/jobs.ts';
import { decideCoalesce } from '../../src/core/minions/idempotency-coalesce.ts';
import { APPLICATION_AUTHORITY } from '../../src/core/minions/submission-authority.ts';
import { hashToken } from '../../src/core/utils.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const GRANT = { source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null };
const token = (engine: BrainEngine, name: string, secret: string, extra: Record<string, unknown> = {}) =>
  engine.insertAccessToken({ name, token_hash: hashToken(secret), scopes: ['read'], permissions: {}, ...GRANT, ...extra } as never);

async function refusal(run: () => Promise<unknown>): Promise<{ code: unknown; constraint: unknown } | null> {
  try {
    await run();
    return null;
  } catch (error) {
    const e = error as { code?: unknown; constraint?: unknown; constraint_name?: unknown };
    if (e.code === 'engine_capability_missing') throw error;
    return { code: e.code, constraint: e.constraint_name ?? e.constraint };
  }
}

parityTest(
  'a name or id finds the live tokens it picks out, by id, and never a revoked one',
  { methods: ['findActiveAccessTokens', 'insertAccessToken', 'revokeAccessToken'] },
  async engine => {
    const a = await token(engine, 'shared-name', 'secret-a', { min_trust: 'operator_curated' });
    const b = await token(engine, 'shared-name', 'secret-b');
    const solo = await token(engine, 'solo-name', 'secret-solo');
    const gone = await token(engine, 'gone-name', 'secret-gone');
    await engine.revokeAccessToken(gone.id);

    const byName = await engine.findActiveAccessTokens('shared-name');
    expect(byName.map(r => r.id)).toEqual([a.id, b.id].sort());
    expect(byName.map(r => r.name)).toEqual(['shared-name', 'shared-name']);
    expect(byName.map(r => r.min_trust).sort()).toEqual([null, 'operator_curated']);
    expect(await engine.findActiveAccessTokens(solo.id)).toEqual([{ id: solo.id, name: 'solo-name', min_trust: null }]);
    expect(await engine.findActiveAccessTokens('gone-name')).toEqual([]);
    expect(await engine.findActiveAccessTokens(gone.id)).toEqual([]);
    expect(await engine.findActiveAccessTokens('no-such-token')).toEqual([]);
    expect(await engine.findActiveAccessTokens('00000000-0000-0000-0000-000000000000')).toEqual([]);
    return { shared: byName.length, floors: byName.map(r => r.min_trust).sort(), keys: Object.keys(byName[0]!).sort() };
  },
);

parityTest(
  'a token read floor is set, replaced and cleared by row id, and a tier outside the six is refused',
  { methods: ['setAccessTokenMinTrust', 'findActiveAccessTokens', 'insertAccessToken'] },
  async engine => {
    const t = await token(engine, 'floor-token', 'secret-floor');
    const other = await token(engine, 'other-token', 'secret-other');
    const floor = async () => (await engine.findActiveAccessTokens(t.id))[0]!.min_trust;
    expect(await floor()).toBeNull();
    await engine.setAccessTokenMinTrust(t.id, 'user_confirmed');
    expect(await floor()).toBe('user_confirmed');
    await engine.setAccessTokenMinTrust(t.id, 'external_untrusted');
    expect(await floor()).toBe('external_untrusted');
    const refused = await refusal(() => engine.setAccessTokenMinTrust(t.id, 'not-a-tier'));
    expect(await floor()).toBe('external_untrusted');
    await engine.setAccessTokenMinTrust(t.id, null);
    expect(await floor()).toBeNull();
    expect((await engine.findActiveAccessTokens(other.id))[0]!.min_trust).toBeNull();
    return { refused };
  },
);

/** One waiting job, admitted the way `MinionQueue.add` makes it. */
async function admit(engine: BrainEngine, name: string, data: Record<string, unknown>): Promise<number> {
  const spec: AdmitJobSpec = {
    insert: {
      name, queue: 'default', status: 'waiting', priority: 3, data, max_attempts: 3, backoff_type: 'exponential', backoff_delay: 1000,
      backoff_jitter: 0.2, delay_until: null, parent_job_id: null, on_child_fail: 'fail_parent', max_children: null, timeout_ms: null,
      lock_duration_ms: null, remove_on_complete: false, remove_on_fail: false, idempotency_key: null, quiet_hours: null, stagger_key: null,
      private_queue_owner_job_id: null, private_queue_owner_token: null, private_queue_lease_until: null,
      submission_authority: APPLICATION_AUTHORITY, spend_authorization: null, max_stalled: null,
    },
    paramCoalesce: null, quotaMaxWaiting: null, backpressure: null, maxSpawnDepth: 5,
  };
  const out = await engine.admitJob(spec, { decide: (tx, row) => decideCoalesce(tx, row, APPLICATION_AUTHORITY) });
  return Number(out.row.id);
}

parityTest(
  'one job reads by id with its row, and an id that does not exist reads as null',
  { methods: ['getJob', 'admitJob'] },
  async engine => {
    const first = await admit(engine, 'extract', { sourceId: 'acme-example' });
    const second = await admit(engine, 'embed', { n: 2 });
    const row = (await engine.getJob(second))!;
    expect(Number(row.id)).toBe(second);
    expect(await engine.getJob(second + 1000)).toBeNull();
    const one = (await engine.getJob(first))!;
    expect(row.created_at).toBeInstanceOf(Date);
    return {
      first: { name: one.name, queue: one.queue, status: one.status, priority: one.priority, data: one.data, attempts: one.attempts },
      second: { name: row.name, status: row.status, data: row.data, created: row.created_at instanceof Date, updated: row.updated_at instanceof Date, started: row.started_at },
      keys: Object.keys(row).sort(),
    };
  },
);
