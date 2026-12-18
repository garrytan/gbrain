/**
 * Doctor's per-queue wedge counts do not read the job history.
 *
 * Protects: `listQueueWedgeCounts` finds the queues by skipping along (queue, status, updated_at) and reads each
 * queue's live jobs and newest completion, with the same rows as a GROUP BY over the table.
 * Fails when: the counts are a `GROUP BY queue` over every job ever run.
 * Seams: none; the statement the call sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { listQueueWedgeCounts } from '../src/core/engine-sql/jobs-health.ts';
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

for (const backend of testBackends()) describe(`doctor wedge counts on a long history (${backend})`, () => {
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

  const insert = (count: number, queue: string, status: string, updated: string, lock = 'NULL') => engine.executeRaw(
    `INSERT INTO minion_jobs (name, queue, status, submission_authority, lock_until, updated_at)
     SELECT 'probe', $2, $3, ${APP}, ${lock}, ${updated} FROM generate_series(1, $1::int) g`, [count, queue, status]);

  test('the same rows per queue, without reading the history', async () => {
    await insert(30_000, 'default', 'completed', `now() - interval '2 days' - g * interval '1 minute'`);
    await insert(1, 'default', 'completed', `now() - interval '90 minutes'`);
    await insert(6, 'default', 'waiting', 'now()');
    await insert(2, 'default', 'active', 'now()', `now() + interval '1 hour'`);
    await insert(3, 'default', 'active', 'now()', `now() - interval '1 hour'`);
    await insert(1, 'shell', 'completed', `now() - interval '30 minutes'`);
    await insert(4, 'only-failed', 'failed', 'now()');
    await insert(5, 'dream-inline-1-abc', 'waiting', 'now()');
    await insert(2, 'zeta', 'waiting', 'now()');
    await engine.executeRaw('ANALYZE minion_jobs');
    const { result, statements } = await recorded(e => listQueueWedgeCounts(e));
    expect(result.map(r => ({ ...r, mins_since_completion: r.mins_since_completion === null ? null : Math.round(r.mins_since_completion) }))).toEqual([
      { queue: 'default', active_healthy: 2, waiting: 6, mins_since_completion: 90 },
      { queue: 'only-failed', active_healthy: 0, waiting: 0, mins_since_completion: null },
      { queue: 'shell', active_healthy: 0, waiting: 0, mins_since_completion: 30 },
      { queue: 'zeta', active_healthy: 0, waiting: 2, mins_since_completion: null },
    ]);
    expect(statements).toHaveLength(1);
    expect(await read(statements[0]!)).toBeLessThan(2000);
  }, 180_000);

  test('more queues than the skip scan walks are still all reported', async () => {
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, queue, status, submission_authority)
       SELECT 'probe', 'many-' || lpad(g::text, 5, '0'), 'waiting', ${APP} FROM generate_series(1, 1100) g`);
    const rows = await listQueueWedgeCounts(engine);
    expect(rows).toHaveLength(1104);
    expect(rows.find(r => r.queue === 'many-01100')).toEqual({ queue: 'many-01100', active_healthy: 0, waiting: 1, mins_since_completion: null });
    expect(rows.find(r => r.queue === 'default')).toMatchObject({ active_healthy: 2, waiting: 6 });
  }, 120_000);
});
