/**
 * SQL reference evidence for the native managed-carry validation. These are
 * database facts, not a second implementation: PGLite and an isolated local
 * Postgres database must agree on the foreign keys, timestamp casts, and
 * receipt predicates the Rust store mirrors.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readManagedMode } from '../src/core/persistence/managed-mode.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const POSTGRES_URL = process.env.GBRAIN_TEST_ALLOW_DATABASE_URL === '1' ? process.env.DATABASE_URL : undefined;
type Backend = 'pglite' | 'postgres';
const backends: Backend[] = POSTGRES_URL ? ['pglite', 'postgres'] : ['pglite'];
let pglite: PGLiteEngine | undefined;
const postgresClosers = new Set<() => Promise<void>>();
let nextSequence = 1;

afterAll(async () => {
  await pglite?.disconnect();
  await Promise.all([...postgresClosers].map(close => close()));
});

async function request(engine: BrainEngine, fields: {
  worktreeId?: string | null; deferredRefreshId?: string | null; intent?: object | null;
  state?: string; completedAt?: string | null; sequence?: number; writer?: boolean;
} = {}): Promise<string> {
  const id = randomUUID();
  const inserted = await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_requests
    (id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,intent,authority,
     intent_bytes,terminal_reservation,worktree_id,deferred_refresh_id,state,completed_at,sequence,
     admitter_version,admitter_host_id,consumer_version,consumer_host_id,published_at)
    SELECT $1::uuid,'local_cli','reference',$2::uuid,'put_page','default',s.incarnation,'reference','digest',$3::jsonb,'{}'::jsonb,
      0,0,$4::uuid,$5::uuid,$6,$7::timestamptz,$8,
      CASE WHEN $9::boolean THEN '0.60.5.0' END,CASE WHEN $9::boolean THEN $10::uuid END,
      CASE WHEN $9::boolean THEN '0.60.5.0' END,CASE WHEN $9::boolean THEN $10::uuid END,
      CASE WHEN $9::boolean THEN now() END
    FROM sources s WHERE s.id='default' RETURNING id::text`, [id, randomUUID(), fields.intent ?? {}, fields.worktreeId ?? null,
    fields.deferredRefreshId ?? null, fields.state ?? 'queued', fields.completedAt ?? null, fields.sequence ?? nextSequence++,
    fields.writer === true, randomUUID()]);
  if (inserted.length !== 1) throw new Error('reference request insert did not find the default source');
  return inserted[0]!.id;
}

async function worktree(engine: BrainEngine): Promise<string> {
  const id = randomUUID();
  await engine.executeRaw('INSERT INTO persistence_worktrees(id) VALUES($1::uuid)', [id]);
  return id;
}

async function refresh(engine: BrainEngine, worktreeId: string, state = 'draining'): Promise<string> {
  const id = randomUUID();
  await engine.executeRaw(`INSERT INTO persistence_worktree_refreshes
    (id,worktree_id,source_ids,principal_id,owner_epoch,topology_generation,state,old_head,target_head,upstream_ref)
    VALUES($1::uuid,$2::uuid,'{default}',$3::uuid,0,1,$4,'old','new','origin/main')`, [id, worktreeId, randomUUID(), state]);
  return id;
}

for (const backend of backends) {
  describe(`managed carry SQL reference (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      nextSequence = 1;
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(POSTGRES_URL!, 'instance', 1));
      else {
        pglite = new PGLiteEngine();
        await pglite.connect({ engine: 'pglite' } as never);
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite!.disconnect();
      }
      await engine.executeRaw(`INSERT INTO sources(id,name) VALUES('default','Default') ON CONFLICT (id) DO NOTHING`);
      if (backend === 'postgres') postgresClosers.add(close);
    }, 120_000);

    test('missing brain guards fail closed and writer-cutoff reads need a non-NULL cutoff', async () => {
      await engine.executeRaw('DELETE FROM persistence_brain WHERE singleton=1');
      await expect(readManagedMode(engine)).rejects.toThrow();

      await engine.executeRaw('INSERT INTO persistence_brain(singleton,writer_version_cutoff) VALUES(1,NULL)');
      await request(engine, { state: 'committed', completedAt: '2026-12-08T12:00:00Z', writer: true });
      const count = async () => Number((await engine.executeRaw<{ count: number }>(`WITH cutoff AS (
        SELECT writer_version_cutoff AS at FROM persistence_brain WHERE singleton=1 AND writer_version_cutoff IS NOT NULL),
        recent AS (SELECT r.*,COALESCE(r.published_at,r.completed_at) AS publication FROM persistence_requests r
          WHERE r.state='committed')
        SELECT COUNT(*)::int AS count FROM (
          SELECT 1 FROM recent r CROSS JOIN cutoff c WHERE r.created_at>=c.at
          UNION ALL
          SELECT 1 FROM recent r CROSS JOIN cutoff c WHERE r.publication>=c.at
        ) seen`))[0]!.count);
      expect(await count()).toBe(0);
      await engine.executeRaw(`UPDATE persistence_brain SET writer_version_cutoff='2000-01-01T00:00:00Z' WHERE singleton=1`);
      expect(await count()).toBe(2);
    });

    test('worktree and refresh references refuse missing targets; only one active refresh may exist', async () => {
      const absent = randomUUID();
      await expect(engine.executeRaw(`INSERT INTO persistence_source_bindings(source_id,source_incarnation,worktree_id)
        VALUES('missing-source',gen_random_uuid(),$1::uuid)`, [absent])).rejects.toThrow(/foreign key|constraint/i);
      await expect(engine.executeRaw(`INSERT INTO persistence_host_bindings(worktree_id,host_id,local_path,coordination_path)
        VALUES($1::uuid,$2::uuid,'/reference','/reference')`, [absent, randomUUID()])).rejects.toThrow(/foreign key|constraint/i);
      await expect(request(engine, { worktreeId: absent })).rejects.toThrow(/foreign key|constraint/i);
      const parent = await request(engine);
      await expect(engine.executeRaw(`INSERT INTO persistence_effects(request_id,kind,data,worktree_id)
        VALUES($1::uuid,'reference','{}'::jsonb,$2::uuid)`, [parent, absent])).rejects.toThrow(/foreign key|constraint/i);
      await expect(refresh(engine, absent)).rejects.toThrow(/foreign key|constraint/i);
      await expect(request(engine, { deferredRefreshId: randomUUID() })).rejects.toThrow(/foreign key|constraint/i);

      const owned = await worktree(engine);
      await refresh(engine, owned, 'draining');
      await expect(refresh(engine, owned, 'syncing')).rejects.toThrow(/unique|duplicate/i);
    });

    test('JSON-null request, effect and topology recovery each retain the SQL recovery barrier', async () => {
      const id = await request(engine, { state: 'committed' });
      await engine.executeRaw("UPDATE persistence_requests SET recovery='null'::jsonb,recovery_bytes=0 WHERE id=$1::uuid", [id]);
      await engine.executeRaw("INSERT INTO persistence_effects(request_id,kind,data,state,recovery) VALUES($1::uuid,'barrier','{}'::jsonb,'failed','null'::jsonb)", [id]);
      await engine.executeRaw(`INSERT INTO persistence_topology_changes(principal_id,request_id,digest,operation,source_id,state,recovery,recovery_bytes)
        VALUES($1::uuid,$2::uuid,'d','claim','default','failed','null'::jsonb,0)`, [randomUUID(),randomUUID()]);
      for (const relation of ['persistence_requests','persistence_effects','persistence_topology_changes']) {
        const [held] = await engine.executeRaw<{ held: number }>(`SELECT COUNT(*)::int AS held FROM ${relation} WHERE recovery IS NOT NULL`);
        expect(held!.held).toBe(1);
      }
    });

    test('timestamp offsets reject bad minutes and equal their corresponding instants', async () => {
      await expect(engine.executeRaw(`SELECT '2026-11-18T02:37:05.215-00:99'::timestamptz`)).rejects.toThrow(/time zone|timestamp|date|invalid/i);
      const [row] = await engine.executeRaw<{ same: boolean }>(`SELECT
        '2026-11-18T04:37:05.215+02:00'::timestamptz =
        '2026-11-17T18:37:05.215-08:00'::timestamptz AS same`);
      expect(row!.same).toBe(true);
    });

    test('managed-sync LIKE underscores are wildcards and receipt ordering puts NULL completion first', async () => {
      const tree = await worktree(engine);
      const ordinary = await request(engine, { worktreeId: tree, sequence: 101, state: 'committed', completedAt: '2026-12-08T12:00:00Z', intent: { kind: 'managed_sync_page', runId: 'run' } });
      await request(engine, { worktreeId: tree, sequence: 102, state: 'committed', completedAt: null, intent: { kind: 'managedXsyncY', runId: 'run' } });
      const newest = await request(engine, { worktreeId: tree, sequence: 103, state: 'committed', completedAt: null, intent: { kind: 'managed_sync_', runId: 'run' } });
      const rows = await engine.executeRaw<{ id: string; kind: string }>(`SELECT id::text,intent->>'kind' AS kind FROM persistence_requests
        WHERE worktree_id=$1::uuid AND state='committed' AND COALESCE(intent->>'kind','') LIKE 'managed_sync_%'
        ORDER BY completed_at DESC NULLS FIRST,sequence DESC`, [tree]);
      expect(rows.map(row => row.kind)).toEqual(['managed_sync_', 'managedXsyncY', 'managed_sync_page']);
      expect(rows.some(row => row.id === ordinary)).toBe(true);
      expect(rows[0]!.id).toBe(newest);
    });
  });
}
