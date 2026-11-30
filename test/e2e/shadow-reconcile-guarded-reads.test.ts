/**
 * What the shadow seed and a reconcile pass read of the owner-only marks is guarded by a check of the same table.
 *
 * 1. Protects: a brain in a schema other than `public` (its `search_path` names the schema first): the probe, the locks
 *    and the completeness test look at the same `owner_only_marks` the row query reads, so marks a restrictive policy
 *    hides are never read as deletions and erased from the store, or copied as missing by the seed.
 * 2. Fails when: the probe resolves `public.owner_only_marks` while the rows come from the schema's own table.
 * 3. Real seams: a NOBYPASSRLS login on Postgres, the owner's ALTER POLICY, `Reconciler` with a recording `rpc` in place
 *    of the Rust store.
 * Run: DATABASE_URL=... bun test test/e2e/shadow-reconcile-guarded-reads.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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

(DATABASE_URL ? describe : describe.skip)('a shadow read of the owner-only marks checks the table it reads (Postgres)', () => {
  let admin: PostgresEngine;
  let close: () => Promise<void>;
  let databaseUrl = '';
  let reader: PostgresEngine;
  const dirs: string[] = [];
  const sources: ReadSource[] = [];

  const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-guarded-')); dirs.push(dir); return dir; };
  const readsOf = (opts: { pauseMs: number }): ReadSource => { const source = openReadSource(reader, opts); sources.push(source); return source; };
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
      async holdOwnerOnly() { return true; },
      async importRelation(_seedId, relation, rows) { sent.push(`${relation}:${rows.length}`); return { imported: rows.length, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} } as never; },
    };
    const outcome = await runSeed(reader as never, target, { primaryEngine: 'postgres', seedId: 'seed-own-schema' } as never)
      .then(() => 'finished', (error: { code?: string }) => error.code ?? String(error));
    expect(outcome).toBe('owner_only_marks_unreadable');
    expect(sent).toEqual([]);
  }, 120_000);
});
