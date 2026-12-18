/**
 * A submission that coalesces by payload finds its match without reading the backlog.
 *
 * Protects: the identical-payload lookup of `admitJob` reads the waiting jobs carrying that payload hash, and returns
 * the newest of them.
 * Fails when: no index covers `data->>'__param_hash'` of waiting jobs, so every such submission reads every waiting job.
 * Seams: none; the statement admission sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { admitJob, type AdmitJobSpec } from '../src/core/engine-sql/jobs.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

function rowsRead(node: PlanNode): number {
  const own = node['Relation Name'] === 'minion_jobs'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1)
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0);
}

type Statement = { text: string; params: unknown[] };

for (const backend of testBackends()) describe(`payload coalescing on a waiting backlog (${backend})`, () => {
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
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  /** `call` on an engine that records the job-table statements it sends. */
  async function recorded<T>(call: (e: BrainEngine) => Promise<T>): Promise<{ result: T; statements: Statement[] }> {
    const statements: Statement[] = [];
    const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
      get(inner, property) {
        if (property === 'executeRaw') return (text: string, params?: unknown[]) => {
          if (text.includes('minion_jobs') && !text.includes('pg_advisory')) statements.push({ text, params: params ?? [] });
          return inner.executeRaw(text, params);
        };
        if (property === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => inner.transaction(tx => fn(wrap(tx)));
        const value = Reflect.get(inner, property);
        return typeof value === 'function' ? value.bind(inner) : value;
      },
    });
    const result = await call(wrap(engine));
    return { result, statements };
  }

  /** Rows of minion_jobs the statement reads on this data. */
  async function read(statement: Statement): Promise<number> {
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.params);
    const raw = row!['QUERY PLAN'];
    return rowsRead(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan);
  }

  const APP = `'{"version":1,"kind":"application"}'::jsonb`;

  async function lookup(): Promise<Statement> {
    const stop = new Error('lookup captured');
    let statement: Statement | undefined;
    const spec = { insert: { name: 'probe', queue: 'default' }, paramCoalesce: { paramHash: 'no-such-hash', maxAgeHours: 24 }, maxSpawnDepth: 5 } as unknown as AdmitJobSpec;
    const tx = { executeRaw: async (text: string, params: unknown[] = []) => {
      if (text.includes('pg_advisory_xact_lock')) return [];
      statement = { text, params };
      throw stop;
    } } as unknown as BrainEngine;
    await expect(admitJob(tx, spec, { decide: async () => 'coalesce' })).rejects.toBe(stop);
    expect(statement!.text).toContain('__param_hash');
    return statement!;
  }
  const find = async (statement: Statement, hash: string) =>
    (await engine.executeRaw<{ id: number }>(statement.text, statement.params.map(p => (p === 'no-such-hash' ? hash : p)))).map(r => r.id);

  test('a payload nobody has queued is looked up without reading the backlog', async () => {
    await engine.executeRaw(
      `INSERT INTO minion_jobs (id, name, status, submission_authority, data, created_at)
       SELECT g, 'probe', 'waiting', ${APP},
              CASE WHEN g % 2 = 0 THEN jsonb_build_object('__param_hash', 'hash-' || g) ELSE '{}'::jsonb END,
              now() - interval '2 hours' + g * interval '1 millisecond'
         FROM generate_series(1, 20000) g`);
    await engine.executeRaw('ANALYZE minion_jobs');
    const statement = await lookup();
    expect(await find(statement, 'no-such-hash')).toEqual([]);
    expect(await read(statement)).toBeLessThan(100);
  }, 180_000);

  test('the newest waiting job with that payload is returned', async () => {
    const statement = await lookup();
    expect(await find(statement, 'hash-400')).toEqual([400]);
    await engine.executeRaw(`UPDATE minion_jobs SET data = '{"__param_hash":"hash-400"}'::jsonb WHERE id = 900`);
    expect(await find(statement, 'hash-400')).toEqual([900]);
    await engine.executeRaw(`UPDATE minion_jobs SET status = 'completed' WHERE id = 900`);
    expect(await find(statement, 'hash-400')).toEqual([400]);
  }, 120_000);
});
