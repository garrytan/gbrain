/**
 * Job listings read one page of rows, however many jobs the table holds.
 *
 * Protects: `gbrain jobs list`, list_jobs (first page and cursor pages) and list_jobs `finished_since` walk an index
 * in their own order and stop at their limit, and return the same jobs in the same order.
 * Fails when: no index serves `created_at` / `finished_at` order, or a cursor bound is only an expression of the
 * column. The listing then scans and sorts the whole job history to return 50 rows.
 * Also protects: the admission lookup for an identical waiting payload keeps reading the waiting jobs only. With an
 * index in `created_at` order and no fence, Postgres answers it by walking the whole history for a match that
 * usually does not exist. The same holds for the supervisor's oldest-waiting age, a `min(created_at)`.
 * Seams: none; the statement each call sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { listJobPage } from '../src/core/minions/job-list-page.ts';
import { listFinishedSince } from '../src/core/minions/terminal-events.ts';
import { admitJob, type AdmitJobSpec } from '../src/core/engine-sql/jobs.ts';
import { readOldestWaitingAge } from '../src/core/engine-sql/jobs-health.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

const JOBS = 30_000;

function rowsRead(node: PlanNode): number {
  const own = node['Relation Name'] === 'minion_jobs'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1)
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0);
}

for (const backend of testBackends()) describe(`job listings on a long history (${backend})`, () => {
  let engine: BrainEngine;

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    // Three jobs share each created_at and each finished_at, so pages break inside a tie.
    await engine.executeRaw(
      `INSERT INTO minion_jobs (id, name, status, submission_authority, created_at, started_at, finished_at, updated_at)
       SELECT g, 'probe', 'completed', '{"version":1,"kind":"application"}'::jsonb,
              timestamptz '2026-01-01' + (g / 3) * interval '1 minute',
              timestamptz '2026-01-01' + (g / 3) * interval '1 minute',
              timestamptz '2026-03-01' + (g / 3) * interval '1 minute' + interval '123456 microseconds',
              timestamptz '2026-03-01' + (g / 3) * interval '1 minute'
         FROM generate_series(1, $1::int) g`, [JOBS]);
    await engine.executeRaw('ANALYZE minion_jobs');
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  async function measured<T>(call: (e: BrainEngine) => Promise<T>): Promise<{ result: T; read: number }> {
    const statements: Array<{ text: string; params: unknown[] }> = [];
    const proxy = new Proxy(engine, {
      get(target, property) {
        if (property === 'executeRaw') return (text: string, params?: unknown[]) => {
          statements.push({ text, params: params ?? [] });
          return target.executeRaw(text, params);
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const result = await call(proxy);
    expect(statements).toHaveLength(1);
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statements[0]!.text}`, statements[0]!.params);
    const raw = row['QUERY PLAN'];
    return { result, read: rowsRead(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan) };
  }

  const down = (from: number, count: number) => Array.from({ length: count }, (_, i) => from - i);
  const up = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

  test('jobs list reads one page', async () => {
    const { result, read } = await measured(e => new MinionQueue(e).getJobs());
    // Ties on created_at have no defined order in this listing: compare the times.
    expect(result.map(j => j.created_at.getTime())).toEqual(down(JOBS, 50).map(id => Date.parse('2026-01-01T00:00:00Z') + Math.floor(id / 3) * 60_000));
    expect(read).toBeLessThan(500);
  }, 120_000);

  test('list_jobs first page reads one page', async () => {
    const { result, read } = await measured(e => listJobPage(e, { limit: 50 }));
    expect(result.jobs.map(j => j.id)).toEqual(down(JOBS, 50));
    expect(read).toBeLessThan(500);
  }, 120_000);

  for (const after of [JOBS / 2, JOBS / 2 + 1, JOBS / 2 + 2]) {
    test(`list_jobs resumes after job ${after} exactly and reads one page`, async () => {
      const micros = (Date.parse('2026-01-01T00:00:00Z') + Math.floor(after / 3) * 60_000) * 1000;
      const { result, read } = await measured(e => listJobPage(e, { limit: 50, cursor: `${micros}:${after}` }));
      expect(result.jobs.map(j => j.id)).toEqual(down(after - 1, 50));
      expect(read).toBeLessThan(500);
    }, 120_000);

    test(`finished_since resumes after job ${after} exactly and reads one page`, async () => {
      const micros = (Date.parse('2026-03-01T00:00:00Z') + Math.floor(after / 3) * 60_000) * 1000 + 123456;
      const { result, read } = await measured(e => listFinishedSince(e, `${micros}:${after}`, { limit: 50 }));
      expect(result.jobs.map(j => j.id)).toEqual(up(after + 1, 50));
      expect(read).toBeLessThan(500);
    }, 120_000);
  }

  test('finished_since from before the history reads one page', async () => {
    const { result, read } = await measured(e => listFinishedSince(e, '2025-01-01T00:00:00Z', { limit: 50 }));
    expect(result.jobs.map(j => j.id)).toEqual(up(1, 50));
    expect(read).toBeLessThan(500);
  }, 120_000);

  test('the lookup for an identical waiting payload does not walk the history', async () => {
    const WAITING = 6000;
    await engine.executeRaw(
      `INSERT INTO minion_jobs (id, name, status, submission_authority, data)
       SELECT $1::int + g, 'probe', 'waiting', '{"version":1,"kind":"application"}'::jsonb, jsonb_build_object('__param_hash', 'hash-' || g)
         FROM generate_series(1, $2::int) g`, [JOBS, WAITING]);
    await engine.executeRaw('ANALYZE minion_jobs');
    const statements: Array<{ text: string; params: unknown[] }> = [];
    const stop = new Error('lookup captured');
    const spec = {
      insert: { name: 'probe', queue: 'default' },
      paramCoalesce: { paramHash: 'no-such-hash', maxAgeHours: null },
      maxSpawnDepth: 5,
    } as unknown as AdmitJobSpec;
    const tx = { executeRaw: async (text: string, params: unknown[] = []) => {
      if (text.includes('pg_advisory_xact_lock')) return [];
      statements.push({ text, params });
      throw stop;
    } } as unknown as BrainEngine;
    await expect(admitJob(tx, spec, { decide: async () => 'coalesce' })).rejects.toBe(stop);
    const lookup = statements[0]!;
    expect(lookup.text).toContain('__param_hash');
    expect(await engine.executeRaw(lookup.text, lookup.params)).toEqual([]);
    const hit = await engine.executeRaw<{ id: number }>(lookup.text, lookup.params.map(p => (p === 'no-such-hash' ? 'hash-17' : p)));
    expect(hit.map(r => r.id)).toEqual([JOBS + 17]);
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${lookup.text}`, lookup.params);
    const raw = row['QUERY PLAN'];
    expect(rowsRead(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan)).toBeLessThan(WAITING * 2);
  }, 120_000);

  test('the oldest waiting age does not walk the history', async () => {
    await engine.executeRaw(`UPDATE minion_jobs SET created_at = now() - interval '2 hours' WHERE id = $1`, [JOBS + 17]);
    const { result, read } = await measured(e => readOldestWaitingAge(e, 'default'));
    expect(Math.round(result! / 60)).toBe(120);
    expect(read).toBeLessThan(12_000);
    expect(await readOldestWaitingAge(engine, 'empty')).toBeNull();
  }, 120_000);
});
