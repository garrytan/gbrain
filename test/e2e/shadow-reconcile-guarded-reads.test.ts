/**
 * What the shadow seed and a reconcile pass read of the primary is guarded by a check of the same tables.
 *
 * 1. Protects: a brain in a schema other than `public` (its `search_path` names the schema first): the probe, the locks
 *    and the completeness test look at the same `owner_only_marks` the row query reads, so marks a restrictive policy
 *    hides are never read as deletions and erased from the store, or copied as missing by the seed. And the highest id
 *    read after a relation's walk is read under the same lock and the same completeness test as the walk, so a policy
 *    tightened in between never turns a failed allocator check into a pass.
 * 2. Fails when: the probe resolves `public.owner_only_marks` while the rows come from the schema's own table; the
 *    highest id is read in its own unguarded transaction and a hidden table reads as empty.
 * 3. Real seams: a NOBYPASSRLS login on Postgres, the owner's ALTER POLICY, `Reconciler` with a recording `rpc` in place
 *    of the Rust store.
 * Run: DATABASE_URL=... bun test test/e2e/shadow-reconcile-guarded-reads.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { openReadSource, type ReadSource } from '../../src/shadow/read-pool.ts';
import { Reconciler } from '../../src/shadow/reconcile.ts';
import { runSeed, type SeedTarget } from '../../src/shadow/seed.ts';
import type { SeedPlan } from '../../src/core/rust-engine/store.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const SUFFIX = randomUUID().replaceAll('-', '').slice(0, 10);
const READER = `gbrain_shadow_guarded_${SUFFIX}`;
const TENANT = `tenant_${SUFFIX}`;
const COUNTED = `shadow_counted_${SUFFIX}`;
/** Long enough for an unblocked ALTER POLICY to commit; a blocked one waits for the read's transaction. */
const RACE_MS = 500;

const planOf = (relations: Array<{ relation: string; key: string[] }>): SeedPlan => ({ relations, carried: [], not_copied: [], gap_columns: [] }) as never;

interface Call { method: string; args: Record<string, unknown> }

/** A store that answers a pass's calls and records them: `digestRows` is what it says it holds of every relation. */
function recordingRpc(plan: SeedPlan, digestRows: number): { rpc: <T>(method: string, args?: Record<string, unknown>) => Promise<T>; calls: Call[] } {
  const calls: Call[] = [];
  const rpc = async (method: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    calls.push({ method, args });
    switch (method) {
      case 'state': return { valid: true, continuity: null };
      case 'seedPlan': return plan;
      case 'relationDigest': return { rows: digestRows, digest: 'aa'.repeat(32) };
      case 'relationEntries': return Array.from({ length: digestRows }, (_, i) => ({ sort: `0${i}`, digest: 'bb'.repeat(32), generation: 0 }));
      case 'replaceInterval': return { displaced: 0, repaired: 0 };
      case 'holdOwnerOnly': return false;
      case 'watermark': return { valid: true };
      default: return undefined;
    }
  };
  return { rpc: rpc as never, calls };
}

(DATABASE_URL ? describe : describe.skip)('a shadow read checks the tables it reads: the marks table, and the highest id of a counted relation (Postgres)', () => {
  let admin: PostgresEngine;
  let close: () => Promise<void>;
  let databaseUrl = '';
  let reader: PostgresEngine;
  const dirs: string[] = [];
  const sources: ReadSource[] = [];

  const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-guarded-')); dirs.push(dir); return dir; };
  const readsOf = (opts: { pauseMs: number }): ReadSource => { const source = openReadSource(reader, opts); sources.push(source); return source; };
  /** Starts the owner's change and gives it time to commit; its promise comes back boxed, to be awaited once the read is done (a lock on the table blocks it until then, and a bare promise would be waited for here). */
  async function tighten(sql: string): Promise<{ altered: Promise<unknown> }> {
    const altered = admin.executeRaw(sql);
    altered.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, RACE_MS));
    return { altered };
  }

  beforeAll(async () => {
    ({ engine: admin, databaseUrl, close } = await isolatedPersistencePostgres(DATABASE_URL!));
    const database = new URL(databaseUrl).pathname.slice(1);
    await admin.executeRaw(`CREATE ROLE ${READER} LOGIN PASSWORD 'shadow-example' NOSUPERUSER NOBYPASSRLS`);
    for (const grant of ['USAGE ON SCHEMA public', 'SELECT ON ALL TABLES IN SCHEMA public', 'EXECUTE ON ALL FUNCTIONS IN SCHEMA public']) {
      await admin.executeRaw(`GRANT ${grant} TO ${READER}`);
    }
    // The brain's schema: its own marks table, hidden from the login by a policy that shows no row. The login reads
    // `public.owner_only_marks` in full (a permissive USING (true) policy), which is the table an unqualified-by-schema
    // probe would look at.
    await admin.executeRaw(`CREATE SCHEMA ${TENANT}`);
    await admin.executeRaw(`GRANT USAGE ON SCHEMA ${TENANT} TO ${READER}`);
    await admin.executeRaw(`CREATE TABLE ${TENANT}.owner_only_marks (LIKE public.owner_only_marks INCLUDING ALL)`);
    await admin.executeRaw(`ALTER TABLE ${TENANT}.owner_only_marks ENABLE ROW LEVEL SECURITY`);
    await admin.executeRaw(`GRANT SELECT ON ${TENANT}.owner_only_marks TO ${READER}`);
    await admin.executeRaw(`CREATE POLICY ${READER}_hidden ON ${TENANT}.owner_only_marks FOR SELECT TO ${READER} USING (false)`);
    await admin.executeRaw(`INSERT INTO ${TENANT}.owner_only_marks (row_table, row_id) VALUES ('*', 'unguarded'), ('pages', '7')`);
    await admin.executeRaw(`CREATE POLICY ${READER}_public_marks ON public.owner_only_marks FOR SELECT TO ${READER} USING (true)`);
    // A table that keeps an id counter, in the schema the login lives in.
    await admin.executeRaw(`CREATE TABLE ${TENANT}.${COUNTED} (id bigint PRIMARY KEY, note text)`);
    await admin.executeRaw(`ALTER TABLE ${TENANT}.${COUNTED} ENABLE ROW LEVEL SECURITY`);
    await admin.executeRaw(`GRANT SELECT ON ${TENANT}.${COUNTED} TO ${READER}`);
    await admin.executeRaw(`CREATE POLICY ${READER}_counted ON ${TENANT}.${COUNTED} FOR SELECT TO ${READER} USING (true)`);
    await admin.executeRaw(`INSERT INTO ${TENANT}.${COUNTED} (id, note) VALUES (3, 'a'), (5, 'b')`);
    await admin.executeRaw(`ALTER ROLE ${READER} IN DATABASE ${database} SET search_path = ${TENANT}, public`);
    const url = new URL(databaseUrl); url.username = READER; url.password = 'shadow-example';
    reader = new PostgresEngine();
    await reader.connect({ engine: 'postgres', database_url: url.toString(), poolSize: 2 } as never);
    const [where] = await reader.executeRaw<{ schema: string }>('SELECT current_schema()::text AS schema');
    expect(where!.schema).toBe(TENANT);
  }, 240_000);

  afterAll(async () => {
    for (const source of sources.splice(0)) await source.close().catch(() => undefined);
    await reader?.disconnect().catch(() => undefined);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    await close?.();
    if (DATABASE_URL) {
      const owner = new PostgresEngine();
      await owner.connect({ engine: 'postgres', database_url: DATABASE_URL, poolSize: 1 } as never);
      await owner.executeRaw(`DROP ROLE IF EXISTS ${READER}`).catch(() => undefined);
      await owner.disconnect();
    }
  }, 60_000);

  beforeEach(async () => {
    await admin.executeRaw(`ALTER POLICY ${READER}_counted ON ${TENANT}.${COUNTED} USING (true)`);
  });

  test('a pass over the marks of a brain in its own schema never erases marks its login cannot read', async () => {
    const { rpc, calls } = recordingRpc(planOf([{ relation: 'owner_only_marks', key: ['row_table', 'row_id'] }]), 2);
    const pass = await new Reconciler({ dir: tmp(), reads: readsOf({ pauseMs: 0 }), rpc }).run('dirty', ['owner_only_marks']);
    expect(calls.filter((c) => c.method === 'replaceInterval' || c.method === 'replaceRelationRows')).toEqual([]);
    expect(pass.error).toBe('owner_only_marks_unreadable');
    expect(pass.repaired_by_relation.owner_only_marks ?? 0).toBe(0);
    expect(calls.some((c) => c.method === 'relationDirty' && c.args.relation === 'owner_only_marks')).toBe(true);
  }, 120_000);

  test('the seed of a brain in its own schema refuses marks its login cannot read', async () => {
    const sent: string[] = [];
    const target: SeedTarget = {
      async seedPlan() { return planOf([{ relation: 'owner_only_marks', key: ['row_table', 'row_id'] }]); },
      async configureSeedFingerprintContext() {},
      async holdOwnerOnly() { return true; },
      async importRelation(_seedId, relation, rows) { sent.push(`${relation}:${rows.length}`); return { imported: rows.length, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} } as never; },
    };
    const outcome = await runSeed(reader as never, target, { primaryEngine: 'postgres', seedId: 'seed-own-schema' } as never)
      .then(() => 'finished', (error: { code?: string }) => error.code ?? String(error));
    expect(outcome).toBe('owner_only_marks_unreadable');
    expect(sent).toEqual([]);
  }, 120_000);

  /**
   * A full pass over the counted relation, with `hook` run in the read that follows the walk's last read of the rows:
   * `outside` ahead of the read's transaction, `inside` after its snapshot is fixed.
   */
  async function countedPass(where: 'outside' | 'inside', hook: () => Promise<void>): Promise<{ calls: Call[]; error: string | undefined }> {
    const store = recordingRpc(planOf([{ relation: COUNTED, key: ['id'] }]), 2);
    const { calls } = store;
    const base = readsOf({ pauseMs: 0 });
    let walked = false;
    let armed = false;
    // The relation's only interval is written once its rows are read: the next read of the primary is the one after the walk.
    const rpc = (async (method: string, args?: Record<string, unknown>) => {
      const answer = await store.rpc(method, args);
      if (method === 'replaceInterval') walked = true;
      return answer;
    }) as typeof store.rpc;
    const reads: ReadSource = {
      pauseMs: 0, close: () => base.close(),
      read: async <T>(fn: Parameters<typeof base.read<T>>[0], opts?: Parameters<typeof base.read<T>>[1]) => {
        const due = walked && !armed;
        if (due) armed = true;
        if (due && where === 'outside') await hook();
        return base.read(async (tx, query, marks) => {
          if (due && where === 'inside') await hook();
          return fn(tx, query, marks);
        }, opts);
      },
    };
    const pass = await new Reconciler({ dir: tmp(), reads, rpc }).run('full');
    return { calls, error: pass.error };
  }

  test('a table tightened after the walk and before its highest id is read fails the allocator check closed', async () => {
    const run = await countedPass('outside', async () => { await admin.executeRaw(`ALTER POLICY ${READER}_counted ON ${TENANT}.${COUNTED} USING (false)`); });
    const checks = run.calls.filter((c) => c.method === 'allocatorCheck');
    // An omitted highest id reads as an empty table to the store: the check must not run on one.
    expect(checks.filter((c) => (c.args.primaryMax as Record<string, string>)[COUNTED] === undefined)).toEqual([]);
    expect(run.error).toBe('reads_limited');
  }, 120_000);

  test('a table tightened while its highest id is read still gives the highest id of the snapshot', async () => {
    let altered: Promise<unknown> | null = null;
    const run = await countedPass('inside', async () => { altered = (await tighten(`ALTER POLICY ${READER}_counted ON ${TENANT}.${COUNTED} USING (false)`)).altered; });
    await altered;
    const maxima = run.calls.filter((c) => c.method === 'allocatorCheck').map((c) => (c.args.primaryMax as Record<string, string>)[COUNTED]);
    expect(altered).not.toBeNull();
    expect(maxima).toEqual(['5']);
    expect(run.error).toBeUndefined();
  }, 120_000);
});
