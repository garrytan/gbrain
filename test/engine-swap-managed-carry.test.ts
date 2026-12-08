/**
 * The managed carry of an engine swap (src/core/engine-swap/managed-carry.ts) against an in-memory store that answers
 * the shadow child's carry calls the way the Rust store does: rows by sort key, a digest entry per row.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the pre-copy, the delta behind the fence and the verification leave the store with exactly the primary's
 *    rows of every carried relation; a pre-copy resumed from its cursor sends no row twice and misses none; lost tracking
 *    and a truncate copy again in full; a store that differs from the primary refuses with `carry_verify_failed`.
 *  - Regression: a carry that reads only the pre-copy, or trusts a cursor from another carry plan, or skips a deleted or
 *    re-keyed row, would cut a managed brain over with persistence rows missing or stale.
 *  - Why existing coverage misses it: the tracking test (engine-sql-managed-carry-tracking.test.ts) records keys only;
 *    the swap run tests drive the real store end to end and cannot place a fault between two batches.
 *  - Seam: the store's RPC (the fake below); the primary is a real PGLite brain with its own triggers.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { CARRY_SCHEMA, CARRY_ROW_TRIGGER, MANAGED_CARRY_KEYS, MANAGED_CARRY_RELATIONS, installCarryTracking } from '../src/core/engine-sql/managed-carry-tracking.ts';
import {
  CarryError, MODE_RELATION, carryAndVerifyManaged, dropManagedTracking, managedCarryPlanDigest, planCarriesManagedMode, precopyManaged, type CarryDeps, type ManagedCarryPlan,
} from '../src/core/engine-swap/managed-carry.ts';
import type { SwapRecord } from '../src/core/engine-swap/record.ts';
import { intervalDigest } from '../src/shadow/follow-digest.ts';
import { carryingPlan } from './helpers/managed-carry-plan.ts';

const RUN = '00000000-0000-4000-8000-00000000cc01';
const WT = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** An in-memory store: per relation, the digest entry of each sort key. `faults` lets a test fail one call. */
function fakeStore() {
  const rel = new Map<string, Map<string, string>>();
  const calls: Array<{ method: string; relation?: string; n: number }> = [];
  let failAt: { method: string; nth: number; relation: string } | null = null;
  const seen = new Map<string, number>();
  const table = (r: string) => { let m = rel.get(r); if (!m) { m = new Map(); rel.set(r, m); } return m; };
  const rpc = async <T,>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
    const relation = args.relation as string | undefined;
    const n = (seen.get(`${method}/${relation}`) ?? 0) + 1;
    seen.set(`${method}/${relation}`, n);
    if (failAt && failAt.method === method && failAt.relation === relation && failAt.nth === n) throw new Error(`killed at ${method} #${n}`);
    if (method === 'carryManagedRows') {
      const ds = args.digests as Array<{ sort: string; digest: string }>;
      calls.push({ method, relation, n: ds.length });
      for (const d of ds) table(relation!).set(d.sort, d.digest);
      return null as T;
    }
    if (method === 'carryManagedDelete') {
      const sorts = args.sorts as string[];
      calls.push({ method, relation, n: sorts.length });
      for (const s of sorts) table(relation!).delete(s);
      return null as T;
    }
    if (method === 'carryManagedClear') { calls.push({ method, relation, n: 0 }); table(relation!).clear(); return null as T; }
    if (method === 'carryManagedEntries') {
      return (args.sorts as string[]).map(sort => ({ sort, digest: table(relation!).get(sort) ?? null })) as T;
    }
    if (method === 'carryManagedFinish') {
      return { relations: MANAGED_CARRY_RELATIONS.map(r => {
        const m = table(r);
        // The store's interval digest: sha256 over each entry in sort-key order, `u32be(len sort) sort digest`.
        const digest = intervalDigest([...m.keys()].sort().map(k => ({ sort: Buffer.from(k, 'hex'), digest: Buffer.from(m.get(k)!, 'hex') }))).toString('hex');
        return { relation: r, rows: m.size, digest };
      }) } as T;
    }
    throw new Error(`unexpected call ${method}`);
  };
  return { rel, calls, rpc, failAt: (method: string, relation: string, nth: number) => { failAt = { method, nth, relation }; seen.clear(); }, clearFault: () => { failAt = null; } };
}

function record(): SwapRecord {
  return { version: 1, run_id: RUN, plan_hash: 'p', policy_hash: 'q', brain: { key: 'k', engine: 'pglite', database_path: '' },
    rust_store: '', shadow_dir: '', state: 'checkpointed', started_at: '', updated_at: '', managed: true, error: null } as SwapRecord;
}

describe('managed carry (PGLite primary, fake store)', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });
  afterEach(async () => {
    await engine.executeRaw(`DROP SCHEMA IF EXISTS ${CARRY_SCHEMA} CASCADE`);
    await engine.executeRaw('DELETE FROM persistence_worktrees');
    await engine.executeRaw('DELETE FROM sync_wanted_markers');
  });

  const deps = (store: ReturnType<typeof fakeStore>, batchRows = 3): CarryDeps & { saves: number } => {
    const d = { primary: engine, rpc: store.rpc, runId: RUN, save: () => { d.saves++; }, now: () => new Date('2026-12-07T00:00:00Z'), batchRows, saves: 0 };
    return d;
  };
  const worktrees = async (from: number, to: number) => {
    for (let i = from; i <= to; i++) await engine.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('${WT(i)}')`);
  };
  const primaryCount = async (relation: string) => Number((await engine.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM ${relation}`))[0]!.n);

  test('the carry plan must carry every tracked relation with its key', () => {
    expect(planCarriesManagedMode(carryingPlan())).toBe(true);
    const missing = carryingPlan();
    missing.relations = missing.relations.filter(r => r.relation !== 'persistence_requests');
    expect(planCarriesManagedMode(missing)).toBe(false);
    const rekeyed = carryingPlan();
    rekeyed.relations.find(r => r.relation === 'sync_wanted_markers')!.key = ['source_id'];
    expect(planCarriesManagedMode(rekeyed)).toBe(false);
    expect(planCarriesManagedMode({ ...carryingPlan(), version: 2 })).toBe(false);
    // The digest ignores the relation order and names a change of key.
    const reordered = { ...carryingPlan(), relations: [...carryingPlan().relations].reverse() };
    expect(managedCarryPlanDigest(reordered)).toBe(managedCarryPlanDigest(carryingPlan()));
    expect(managedCarryPlanDigest(rekeyed)).not.toBe(managedCarryPlanDigest(carryingPlan()));
  });

  test('writes after the pre-copy (insert, update, delete, key change) reach the store behind the fence, and the carry verifies', async () => {
    await worktrees(1, 7);
    await engine.executeRaw(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'pull', 'test')`);
    const store = fakeStore();
    const r = record();
    await precopyManaged(deps(store), r, carryingPlan());
    expect(r.managed_carry!.precopy.done).toBe(true);
    expect(store.rel.get('persistence_worktrees')!.size).toBe(7);
    // The mode record stays out of the store until the carry behind the fence (MODE_RELATION).
    expect(store.rel.get(MODE_RELATION)?.size ?? 0).toBe(0);
    // Live writes between the pre-copy and the fence.
    await worktrees(8, 9);
    await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = '${WT(2)}'`);
    await engine.executeRaw(`UPDATE persistence_worktrees SET id = '${WT(20)}' WHERE id = '${WT(3)}'`);
    await engine.executeRaw(`UPDATE sync_wanted_markers SET requested_by = 'other' WHERE source_id = 'default'`);
    await carryAndVerifyManaged(deps(store), r, carryingPlan());
    expect(store.rel.get('persistence_worktrees')!.size).toBe(await primaryCount('persistence_worktrees'));
    expect(r.managed_carry!.delta).toMatchObject({ carried: 4, deleted: 2, recopied: [MODE_RELATION] });
    expect(store.rel.get(MODE_RELATION)!.size).toBe(1);
    const v = r.managed_carry!.verified!;
    expect(v.plan_digest).toBe(managedCarryPlanDigest(carryingPlan()));
    expect(v.relations.find(x => x.relation === 'persistence_worktrees')).toMatchObject({ rows: 8, checked_keys: 5 });
    expect(v.relations.find(x => x.relation === 'sync_wanted_markers')).toMatchObject({ rows: 1, checked_keys: 1 });
  });

  test('a pre-copy killed between batches resumes from its cursor and sends no row twice', async () => {
    await worktrees(1, 10);
    const store = fakeStore();
    const r = record();
    store.failAt('carryManagedRows', 'persistence_worktrees', 3); // after two batches of three
    const killed = await precopyManaged(deps(store), r, carryingPlan()).then(() => null, (e: unknown) => e);
    expect(String(killed)).toContain('killed');
    expect(r.managed_carry!.precopy).toMatchObject({ relation: 'persistence_worktrees', done: false });
    expect(r.managed_carry!.precopy.after).toEqual([WT(6)]);
    store.clearFault();
    const before = store.calls.length;
    await precopyManaged(deps(store), r, carryingPlan());
    const resent = store.calls.slice(before).filter(c => c.method === 'carryManagedRows' && c.relation === 'persistence_worktrees');
    expect(resent.reduce((n, c) => n + c.n, 0)).toBe(4);
    // A relation resumed past its start is not emptied again.
    expect(store.calls.slice(before).some(c => c.method === 'carryManagedClear' && c.relation === 'persistence_worktrees')).toBe(false);
    expect(store.rel.get('persistence_worktrees')!.size).toBe(10);
    await carryAndVerifyManaged(deps(store), r, carryingPlan());
    expect(r.managed_carry!.verified).toBeTruthy();
  });

  test('tracking that is no longer intact copies every relation again behind the fence', async () => {
    await worktrees(1, 4);
    const store = fakeStore();
    const r = record();
    await precopyManaged(deps(store), r, carryingPlan());
    // A trigger is dropped and a write lands while it is gone: no evidence of it exists.
    await engine.executeRaw(`DROP TRIGGER ${CARRY_ROW_TRIGGER} ON persistence_worktrees`);
    await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = '${WT(1)}'`);
    await carryAndVerifyManaged(deps(store), r, carryingPlan());
    expect(r.managed_carry!.delta!.recopied).toEqual([...MANAGED_CARRY_RELATIONS].sort());
    expect(store.rel.get('persistence_worktrees')!.size).toBe(3);
  });

  test('a truncate copies that relation again in full', async () => {
    await engine.executeRaw(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'pull', 'test')`);
    const store = fakeStore();
    const r = record();
    await precopyManaged(deps(store), r, carryingPlan());
    const before = [...store.rel.get('sync_wanted_markers')!.values()];
    await engine.executeRaw('TRUNCATE sync_wanted_markers');
    await engine.executeRaw(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'pull', 'after')`);
    await carryAndVerifyManaged(deps(store), r, carryingPlan());
    expect(r.managed_carry!.delta!.recopied).toEqual([MODE_RELATION, 'sync_wanted_markers']);
    expect(store.rel.get('sync_wanted_markers')!.size).toBe(1);
    expect([...store.rel.get('sync_wanted_markers')!.values()]).not.toEqual(before);
  });

  test('a store that differs from the primary refuses with carry_verify_failed and records no verification', async () => {
    await worktrees(1, 4);
    const store = fakeStore();
    const r = record();
    await precopyManaged(deps(store), r, carryingPlan());
    await engine.executeRaw(`UPDATE persistence_worktrees SET id = '${WT(30)}' WHERE id = '${WT(4)}'`);
    // The store loses a row the delta never touches: the count check catches it.
    const lost = [...store.rel.get('persistence_worktrees')!.keys()][0]!;
    store.rel.get('persistence_worktrees')!.delete(lost);
    const error = await carryAndVerifyManaged(deps(store), r, carryingPlan()).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(CarryError);
    expect((error as CarryError).code).toBe('carry_verify_failed');
    expect(r.managed_carry!.verified).toBeUndefined();
  });

  test('a changed row whose digest differs in the store refuses', async () => {
    await worktrees(1, 2);
    const store = fakeStore();
    const r = record();
    await precopyManaged(deps(store), r, carryingPlan());
    await engine.executeRaw(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'pull', 'test')`);
    const rpc = store.rpc;
    const tampering: CarryDeps = { ...deps(store), rpc: async <T,>(m: string, a?: Record<string, unknown>) => {
      if (m === 'carryManagedRows' && a?.relation === 'sync_wanted_markers') {
        a = { ...a, digests: (a.digests as Array<{ sort: string }>).map(d => ({ sort: d.sort, digest: 'ff' })) };
      }
      return rpc<T>(m, a);
    } };
    const error = await carryAndVerifyManaged(tampering, r, carryingPlan()).then(() => null, (e: unknown) => e);
    expect((error as CarryError).code).toBe('carry_verify_failed');
  });

  test('a relation copied whole behind the fence refuses when the store\'s digest of it is not the digest of the rows sent', async () => {
    await worktrees(1, 2);
    const store = fakeStore();
    const r = record();
    await precopyManaged(deps(store), r, carryingPlan());
    const rpc = store.rpc;
    // Same row count, different content: the count check alone cannot see it.
    const tampering: CarryDeps = { ...deps(store), rpc: async <T,>(m: string, a?: Record<string, unknown>) => {
      const out = await rpc<T>(m, a);
      if (m !== 'carryManagedFinish') return out;
      const f = out as { relations: Array<{ relation: string; digest: string }> };
      return { relations: f.relations.map(x => x.relation === MODE_RELATION ? { ...x, digest: 'ee' } : x) } as T;
    } };
    const error = await carryAndVerifyManaged(tampering, r, carryingPlan()).then(() => null, (e: unknown) => e);
    expect((error as CarryError).code).toBe('carry_verify_failed');
    expect((error as CarryError).message).toContain(`${MODE_RELATION}: the rows copied from the primary`);
    expect(r.managed_carry!.verified).toBeUndefined();
    // The same run against the honest store verifies.
    await carryAndVerifyManaged(deps(fakeStore()), record(), carryingPlan());
  });

  test('a cursor from another carry plan starts the pre-copy over, and a fenced run with no pre-copy copies behind the fence', async () => {
    await worktrees(1, 5);
    const store = fakeStore();
    const r = record();
    r.managed_carry = { plan_digest: 'another-plan', precopy: { relation: 'persistence_worktrees', after: [WT(3)], rows: 3, done: false, at: '' } };
    await precopyManaged(deps(store), r, carryingPlan());
    expect(r.managed_carry!.plan_digest).toBe(managedCarryPlanDigest(carryingPlan()));
    expect(store.rel.get('persistence_worktrees')!.size).toBe(5);
    const fenced = record();
    const store2 = fakeStore();
    await carryAndVerifyManaged(deps(store2), fenced, carryingPlan());
    expect(fenced.managed_carry!.precopy.done).toBe(true);
    expect(fenced.managed_carry!.verified!.relations.find(x => x.relation === 'persistence_worktrees')!.rows).toBe(5);
  });

  test('a drop and a reinstall of the same run between the pre-copy and the fence: the carry copies every relation again and the store matches the primary', async () => {
    await worktrees(1, 4);
    const store = fakeStore();
    const r = record();
    await precopyManaged(deps(store), r, carryingPlan());
    const first = r.managed_carry!.install_id;
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    // A write lands, then the tracking is replaced by another installation of the same run (empty evidence, every check passes).
    await engine.executeRaw(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'pull', 'late')`);
    await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = '${WT(2)}'`);
    await dropManagedTracking(engine, RUN);
    expect((await installCarryTracking(engine, RUN)).installed).toBe(true);
    await carryAndVerifyManaged(deps(store), r, carryingPlan());
    expect(r.managed_carry!.delta!.recopied).toEqual([...MANAGED_CARRY_RELATIONS].sort());
    expect([...store.rel.get('persistence_worktrees')!.keys()]).toHaveLength(3);
    expect(store.rel.get('sync_wanted_markers')!.size).toBe(1);
    expect(r.managed_carry!.verified).toBeTruthy();
  });

  test('a changed row that no tracking recorded is still carried when the installation was replaced: its new value reaches the store', async () => {
    await worktrees(1, 3);
    await engine.executeRaw(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'pull', 'before')`);
    const store = fakeStore();
    const r = record();
    await precopyManaged(deps(store), r, carryingPlan());
    const before = [...store.rel.get('sync_wanted_markers')!.values()];
    await engine.executeRaw(`UPDATE sync_wanted_markers SET requested_by = 'after' WHERE source_id = 'default'`);
    await dropManagedTracking(engine, RUN);
    await installCarryTracking(engine, RUN);
    await carryAndVerifyManaged(deps(store), r, carryingPlan());
    expect([...store.rel.get('sync_wanted_markers')!.values()]).not.toEqual(before);
    expect(r.managed_carry!.verified!.relations.find(x => x.relation === 'sync_wanted_markers')).toMatchObject({ rows: 1 });
  });

  test('a pre-copy resumed after its installation was replaced starts over, and a record with no installation id copies every relation again behind the fence', async () => {
    await worktrees(1, 10);
    const store = fakeStore();
    const r = record();
    store.failAt('carryManagedRows', 'persistence_worktrees', 3);
    await precopyManaged(deps(store), r, carryingPlan()).then(() => null, (e: unknown) => e);
    expect(r.managed_carry!.precopy.after).toEqual([WT(6)]);
    const killedUnder = r.managed_carry!.install_id;
    // A copied row changes while no tracking is installed, then the run installs again (the same run, another installation).
    await dropManagedTracking(engine, RUN);
    await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = '${WT(1)}'`);
    store.clearFault();
    const before = store.calls.length;
    await precopyManaged(deps(store), r, carryingPlan());
    expect(r.managed_carry!.install_id).not.toBe(killedUnder);
    expect(store.calls.slice(before).some(c => c.method === 'carryManagedClear' && c.relation === 'persistence_worktrees')).toBe(true);
    expect(store.rel.get('persistence_worktrees')!.size).toBe(9);
    await carryAndVerifyManaged(deps(store), r, carryingPlan());
    expect(r.managed_carry!.delta!.recopied).toEqual([MODE_RELATION]);
    // A record from a build that kept no installation id cannot say which installation its pre-copy covered.
    const legacy = record();
    const store2 = fakeStore();
    await precopyManaged(deps(store2), legacy, carryingPlan());
    delete (legacy.managed_carry as { install_id?: string }).install_id;
    await carryAndVerifyManaged(deps(store2), legacy, carryingPlan());
    expect(legacy.managed_carry!.delta!.recopied).toEqual([...MANAGED_CARRY_RELATIONS].sort());
  });

  test('rows of an inheritance child that existed only while the pre-copy ran never reach the store, and a child still present behind the fence refuses', async () => {
    await worktrees(1, 4);
    const store = fakeStore();
    const rpc = store.rpc;
    let planted = false;
    const planting: CarryDeps = { ...deps(store), rpc: async <T,>(m: string, a?: Record<string, unknown>) => {
      const result = await rpc<T>(m, a);
      if (!planted && m === 'carryManagedRows' && a?.relation === 'persistence_worktrees') {
        planted = true;
        await engine.executeRaw(`CREATE TABLE persistence_worktrees_kid () INHERITS (persistence_worktrees)`);
        await engine.executeRaw(`INSERT INTO persistence_worktrees_kid (id) VALUES ('${WT(99)}')`);
      }
      return result;
    } };
    const r = record();
    try {
      await precopyManaged(planting, r, carryingPlan());
      expect(planted).toBe(true);
      // The child (and its row) is gone before the fence: the layout passes again and nothing records the row it held.
      await engine.executeRaw(`DROP TABLE persistence_worktrees_kid`);
      await carryAndVerifyManaged(deps(store), r, carryingPlan());
      expect([...store.rel.get('persistence_worktrees')!.keys()]).toHaveLength(4);
      expect(r.managed_carry!.verified).toBeTruthy();
      // A child that is still there behind the fence holds rows this carry does not move.
      await engine.executeRaw(`CREATE TABLE persistence_worktrees_kid () INHERITS (persistence_worktrees)`);
      const again = await carryAndVerifyManaged(deps(store), r, carryingPlan()).then(() => null, (e: unknown) => e);
      expect(again).toBeInstanceOf(CarryError);
      expect((again as CarryError).code).toBe('carry_tracking_unsupported_layout');
    } finally { await engine.executeRaw(`DROP TABLE IF EXISTS persistence_worktrees_kid`); }
  });

  test('every carried relation has the key the tracking records', () => {
    const plan: ManagedCarryPlan = carryingPlan();
    for (const r of plan.relations) expect(r.key).toEqual([...MANAGED_CARRY_KEYS[r.relation as keyof typeof MANAGED_CARRY_KEYS]]);
  });
});
