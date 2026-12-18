/**
 * `gbrain status` finds the last completed job without reading every completed job.
 *
 * Protects: the workers snapshot reads each queue's newest completion from the end of (queue, status, updated_at),
 * with the same answer as `max(updated_at)` over the table.
 * Fails when: the read is `max(updated_at) WHERE status = 'completed'` with no queue, which visits every completed job.
 * Seams: none; the statement the call sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildWorkersSnapshot } from '../src/commands/status.ts';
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

for (const backend of testBackends()) describe(`status last completed on a long history (${backend})`, () => {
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

  const insert = (count: number, queue: string, status: string, updated: string) => engine.executeRaw(
    `INSERT INTO minion_jobs (name, queue, status, submission_authority, updated_at)
     SELECT 'probe', $2, $3, ${APP}, ${updated} FROM generate_series(1, $1::int) g`, [count, queue, status]);
  const snapshot = () => recorded(e => buildWorkersSnapshot(e, { pidFile: '/nonexistent/synthetic-supervisor.pid', queue: 'synthetic-probe' }));

  test('a table with no jobs reports none', async () => {
    expect((await snapshot()).result.last_completed_at).toBeNull();
  }, 120_000);

  test('the newest completion of any queue, without reading the history', async () => {
    await insert(30_000, 'default', 'completed', `timestamptz '2026-01-01' + g * interval '1 minute'`);
    await insert(1, 'shell', 'completed', `timestamptz '2027-03-04 05:06:07'`);
    await insert(3, 'shell', 'failed', `timestamptz '2029-01-01'`);
    await insert(3, 'zeta', 'waiting', `timestamptz '2029-01-01'`);
    await engine.executeRaw('ANALYZE minion_jobs');
    const { result, statements } = await snapshot();
    expect(result.last_completed_at).toBe(new Date('2027-03-04T05:06:07Z').toISOString());
    const statement = statements.find(s => s.text.includes('last_completed'))!;
    expect(await read(statement)).toBeLessThan(2000);
  }, 180_000);

  test('the newest completion is found when there are more queues than the skip scan walks', async () => {
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, queue, status, submission_authority, updated_at)
       SELECT 'probe', 'many-' || lpad(g::text, 5, '0'), 'completed', ${APP}, timestamptz '2027-04-01' + g * interval '1 second'
         FROM generate_series(1, 1100) g`);
    expect((await snapshot()).result.last_completed_at).toBe(new Date(Date.parse('2027-04-01T00:00:00Z') + 1_100_000).toISOString());
  }, 120_000);
});
