/**
 * v345 (GST-4137, #10605): three reads of managed brains filtered on a JSON key no index held. Atom discovery and the
 * extract_atoms backlog count matched every page against the managed-atoms checkpoints by `completed_keys->0->>'pageId'`
 * (quadratic: 0.8 s at 2,000 pages, 3.4 s at 4,000); the sync tail's imported-slugs read and an atom batch's row lookup
 * read every receipt of the source by `intent->>'passId'` and `intent->>'runKey'`. The migration builds one index for each
 * in the online shape (`transaction: false`, an empty `sql`, a `buildIndexOnline` handler) and each read's plan uses it.
 *
 * The migration is found by its name, never by its number: the number is confirmed at landing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { readRequestIndexStates } from '../src/core/persistence/checkpoint-validation.ts';
import { PERSISTENCE_REQUEST_ATOM_RUN_INDEX, PERSISTENCE_REQUEST_ONLINE_INDEXES, PERSISTENCE_REQUEST_PASS_INDEX, PERSISTENCE_SCHEMA_STATEMENTS } from '../src/core/persistence/schema.ts';
import { MANAGED_ATOM_PAGE_CHECKPOINT_INDEX, MANAGED_READ_INDEXES } from '../src/core/schema-migrations/v345-managed-read-indexes.ts';
import { ATOM_BATCH_ROWS_SQL, MANAGED_ATOM_DISCOVERY_SQL } from '../src/core/persistence/atom-maintenance.ts';
import { SYNC_TAIL_IMPORTED_SLUGS_SQL } from '../src/core/persistence/sync-tail.ts';
import { countExtractAtomsBacklog, discoverExtractablePages } from '../src/core/cycle/extract-atoms.ts';
import { MIGRATIONS } from '../src/core/schema-migrations/registry.generated.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { runRepair, resolveRepairScope } from '../src/core/repair/core.ts';
import { requestIndexesRepair } from '../src/core/repair/request-indexes.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const migration = MIGRATIONS.find(m => m.name === 'managed_read_indexes');
const REQUEST_INDEXES = [PERSISTENCE_REQUEST_PASS_INDEX, PERSISTENCE_REQUEST_ATOM_RUN_INDEX];
const SEQ_SCAN = (table: string) => new RegExp(`"Node Type":\\s*"Seq Scan",[^}]*"Relation Name":\\s*"${table}"`);

describe('v345 the managed read index migration module', () => {
  test('is registered once, in the online-index shape', () => {
    expect(MIGRATIONS.filter(m => m.name === 'managed_read_indexes')).toHaveLength(1);
    expect(migration).toMatchObject({ idempotent: true, transaction: false, sql: '' });
    // pregate-literal: LATEST_SCHEMA_VERSION=344 master's latest before this migration, so a renumber stays above it
    expect(migration!.version).toBeGreaterThan(344);
    expect(migration!.version).toBeLessThanOrEqual(LATEST_SCHEMA_VERSION);
  });
  test('is DDL only, partial on the rows each read can return, and the request indexes are known to repair and doctor', () => {
    expect(MANAGED_ATOM_PAGE_CHECKPOINT_INDEX.sql).toMatch(/ON op_checkpoints\(\(completed_keys->0->>'pageId'\)\) WHERE op='managed-atoms'$/);
    expect(PERSISTENCE_REQUEST_PASS_INDEX.sql).toMatch(/ON persistence_requests\(source_id,\(intent->>'passId'\)\) WHERE intent \? 'passId'$/);
    expect(PERSISTENCE_REQUEST_ATOM_RUN_INDEX.sql).toMatch(/ON persistence_requests\(source_id,\(intent->>'runKey'\)\) WHERE intent->>'kind' LIKE 'managed_atom_%'$/);
    for (const index of MANAGED_READ_INDEXES) expect(index.sql).not.toMatch(/ALTER TABLE|ADD COLUMN|UPDATE /i);
    for (const index of REQUEST_INDEXES) {
      expect(PERSISTENCE_SCHEMA_STATEMENTS.some(sql => sql.includes(index.name))).toBe(false);
      expect(PERSISTENCE_REQUEST_ONLINE_INDEXES.map(i => i.name)).toContain(index.name);
    }
  });
  test('fails instead of recording itself applied while another session still builds an index', async () => {
    const engine = {
      kind: 'postgres',
      executeRaw: async (sql: string) => sql.includes('pg_stat_progress_create_index') ? [{ valid: false, building: true }] : [],
    } as unknown as BrainEngine;
    await expect(migration!.handler!(engine)).rejects.toThrow(`${MANAGED_ATOM_PAGE_CHECKPOINT_INDEX.name} is being built by another session; rerun the migration once it finishes`);
  });
});

for (const backend of testBackends()) describe(`[${backend}] v345 the managed read indexes on a brain`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  const ctx = () => ({ engine, config: { engine: backend }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } }) as unknown as OperationContext;
  const present = async () => (await engine.executeRaw<{ name: string | null }>(
    'SELECT to_regclass(n)::text AS name FROM unnest($1::text[]) n', [MANAGED_READ_INDEXES.map(i => i.name)])).map(row => row.name !== null);
  const plan = async (sql: string, params: unknown[]) => JSON.stringify(await engine.executeRaw(`EXPLAIN (FORMAT JSON) ${sql}`, params));
  /**
   * A statement's plan as it ran, and its own work: EXPLAIN ANALYZE's execution time less the time Postgres spent
   * JIT-compiling it. At 6,000 pages Postgres JIT-compiles the count and the discovery read, about 1.9 s of a 2 s run
   * whether the index is there or not, so a wall clock on those calls measured the compiler on a busy runner (#10691).
   */
  const analyze = async (sql: string, params: unknown[]) => {
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    const raw = row!['QUERY PLAN'];
    const [top] = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ 'Execution Time': number; JIT?: { Timing?: { Total?: number } } }>;
    return { plan: JSON.stringify(top), workMs: top!['Execution Time'] - (top!.JIT?.Timing?.Total ?? 0) };
  };
  const dropAll = async () => { for (const index of MANAGED_READ_INDEXES) await engine.executeRaw(`DROP INDEX ${index.name}`); };

  beforeAll(async () => {
    if (backend === 'pglite') { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    else { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; closePostgres = pg.close; }
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); await closePostgres?.(); }, 60_000);

  test('a current brain has every index; the handler is a no-op on it and rebuilds dropped ones, and repair rebuilds the request indexes', async () => {
    expect(await present()).toEqual([true, true, true]);
    await migration!.handler!(engine);
    expect(await present()).toEqual([true, true, true]);
    await dropAll();
    expect(await present()).toEqual([false, false, false]);
    await migration!.handler!(engine);
    expect(await present()).toEqual([true, true, true]);
    for (const index of REQUEST_INDEXES) await engine.executeRaw(`DROP INDEX ${index.name}`);
    const scope = await resolveRepairScope(engine);
    expect(await runRepair(ctx(), requestIndexesRepair, scope, { apply: false })).toMatchObject({ affected: 2 });
    expect(await runRepair(ctx(), requestIndexesRepair, scope, { apply: true })).toMatchObject({ applied: 2, complete: true });
    expect((await readRequestIndexStates(engine, REQUEST_INDEXES)).map(row => row.state)).toEqual(['valid', 'valid']);
  }, 120_000);

  test('the sync tail and atom batch reads use their index on a large request table, and scanned it without', async () => {
    // 60k receipts of other passes and runs, as on a long-lived managed brain; 5 of the pass and 3 of the run read here.
    await engine.executeRaw(`INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,intent,authority,
        intent_bytes,terminal_reservation,state,compacted,created_at,completed_at)
      SELECT 'local_cli','seed',gen_random_uuid(),CASE WHEN g%2=0 THEN 'put_page' ELSE 'submit_job' END,'default',(SELECT incarnation FROM sources WHERE id='default'),'seed-'||g,'d',
        CASE WHEN g%2=0 THEN jsonb_build_object('kind','managed_sync_import','passId',CASE WHEN g<=10 THEN 'pass-a' ELSE 'pass-'||(g/500) END,'pad',repeat('x',500))
          ELSE jsonb_build_object('kind','managed_atom_page','runKey',CASE WHEN g<=6 THEN 'run-a' ELSE 'run-'||(g/50) END,'pad',repeat('x',500)) END,
        '{}'::jsonb,1,64,'committed',false,now()-interval '2 hours',now()-interval '1 hour'
      FROM generate_series(1,60000) g`);
    await engine.executeRaw('ANALYZE persistence_requests');
    const tail = [[], JSON.stringify([{ run_id: 'pass-a', since: new Date(Date.now() - 86_400_000).toISOString(), at: new Date().toISOString() }]), 'default'];
    const [inc] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id='default'`);
    const batch = ['default', inc!.incarnation, 'local_cli', 'seed', 'run-a', '00000000-0000-4000-8000-000000000001', []];
    const tailPlan = await plan(SYNC_TAIL_IMPORTED_SLUGS_SQL, tail);
    expect(tailPlan).toContain(PERSISTENCE_REQUEST_PASS_INDEX.name);
    expect(tailPlan).not.toMatch(SEQ_SCAN('persistence_requests'));
    const batchPlan = await plan(ATOM_BATCH_ROWS_SQL, batch);
    expect(batchPlan).toContain(PERSISTENCE_REQUEST_ATOM_RUN_INDEX.name);
    expect(batchPlan).not.toMatch(SEQ_SCAN('persistence_requests'));
    expect((await engine.executeRaw(SYNC_TAIL_IMPORTED_SLUGS_SQL, tail)).length).toBe(5);
    expect((await engine.executeRaw(ATOM_BATCH_ROWS_SQL, batch)).length).toBe(3);

    for (const index of REQUEST_INDEXES) await engine.executeRaw(`DROP INDEX ${index.name}`);
    expect(await plan(SYNC_TAIL_IMPORTED_SLUGS_SQL, tail)).toMatch(SEQ_SCAN('persistence_requests'));
    await migration!.handler!(engine);
    await engine.executeRaw('ANALYZE persistence_requests');
    expect(await plan(SYNC_TAIL_IMPORTED_SLUGS_SQL, tail)).toContain(PERSISTENCE_REQUEST_PASS_INDEX.name);
  }, 180_000);

  test('GST-4137: the backlog count probes the checkpoint index per page, and the count and discovery stay fast at 6,000 settled pages', async () => {
    const pages = 6_000;
    await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,content_hash)
      SELECT 'default','scale/p-'||g,'meeting','p '||g,repeat('settled words '||g||' ',50),md5('scale'||g) FROM generate_series(1,${pages}) g`);
    await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
      SELECT 'managed-atoms',md5('run'||p.id),jsonb_build_array(jsonb_build_object('sourceId','default','incarnation',(SELECT incarnation::text FROM sources WHERE id='default'),
        'kind','page','locator',p.slug,'pageId',p.id,'contentHash',p.content_hash,'withdrawnAt',null)) FROM pages p WHERE p.slug LIKE 'scale/%'`);
    await engine.executeRaw('ANALYZE pages'); await engine.executeRaw('ANALYZE op_checkpoints');
    // The count's and the discovery's real statements, captured: the exclusion sits inside an OR (the renamed-private
    // re-offer), which keeps it a per-page subplan rather than an anti-join, so without the index each page scanned every
    // checkpoint.
    const exclusionLine = MANAGED_ATOM_DISCOVERY_SQL.split('\n')[0]!.trim();
    const reads: Array<{ sql: string; params: unknown[] }> = [];
    const executeRaw = engine.executeRaw.bind(engine);
    Object.assign(engine, { executeRaw: (async (sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes(exclusionLine)) reads.push({ sql, params: params ?? [] });
      return executeRaw(sql, params as unknown[], opts as never);
    }) as BrainEngine['executeRaw'] });
    try {
      expect(await countExtractAtomsBacklog(engine, 'default')).toBe(0);
      expect(await discoverExtractablePages(engine, 'default')).toEqual([]);
    } finally { delete (engine as { executeRaw?: unknown }).executeRaw; }
    const counted = reads.find(read => read.sql.includes('SELECT COUNT(*) AS cnt FROM pages p'));
    const discovered = reads.find(read => read !== counted);
    expect(counted).toBeDefined();
    expect(discovered).toBeDefined();
    for (const read of [counted!, discovered!]) {
      const { plan: indexed, workMs } = await analyze(read.sql, read.params);
      expect(indexed).toContain(MANAGED_ATOM_PAGE_CHECKPOINT_INDEX.name);
      expect(indexed).not.toMatch(SEQ_SCAN('op_checkpoints'));
      // With the index each does about 80 ms of work here; without it about 5 s on Postgres and 8 s on PGLite (3.4 s at
      // 4,000 pages, growing with the square).
      expect(workMs).toBeLessThan(3_000);
    }

    await engine.executeRaw(`DROP INDEX ${MANAGED_ATOM_PAGE_CHECKPOINT_INDEX.name}`);
    for (const read of [counted!, discovered!]) expect(await plan(read.sql, read.params)).toMatch(SEQ_SCAN('op_checkpoints'));
    await migration!.handler!(engine);
    await engine.executeRaw('ANALYZE op_checkpoints');
    for (const read of [counted!, discovered!]) expect(await plan(read.sql, read.params)).toContain(MANAGED_ATOM_PAGE_CHECKPOINT_INDEX.name);
  }, 240_000);
});
