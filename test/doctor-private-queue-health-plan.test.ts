/**
 * Doctor's private-queue health reads the private queues' jobs and nothing else.
 *
 * Protects: `listPrivateQueueHealth` finds the `dream-inline-*` queues by skipping along (queue, status, updated_at)
 * and aggregates only their rows, with the same result as a GROUP BY over the table.
 * Fails when: the statement is a `GROUP BY queue` over `queue LIKE 'dream-inline-%'`, which scans the whole job history.
 * Seams: none; the statement the call sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { listPrivateQueueHealth } from '../src/core/engine-sql/jobs-health.ts';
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

for (const backend of testBackends()) describe(`doctor private queue health on a long history (${backend})`, () => {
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

  const insert = (count: number, queue: string, status: string, created: string, data = '{}', lock = 'NULL') => engine.executeRaw(
    `INSERT INTO minion_jobs (name, queue, status, submission_authority, lock_until, created_at, data)
     SELECT 'probe', $2, $3, ${APP}, ${lock}, ${created}, $4::text::jsonb FROM generate_series(1, $1::int) g`, [count, queue, status, data]);

  test('the same rows per private queue, without reading the other jobs', async () => {
    await insert(30_000, 'default', 'completed', `now() - interval '2 days'`);
    await insert(2, 'dream-inline-1-abc', 'completed', `now() - interval '5 hours'`, '{"source_id":"notes"}');
    await insert(3, 'dream-inline-1-abc', 'waiting', `now() - interval '2 hours'`, '{"source_id":"mail"}');
    await insert(1, 'dream-inline-1-abc', 'delayed', `now() - interval '3 hours'`);
    await insert(1, 'dream-inline-1-abc', 'active', `now()`, '{}', `now() + interval '1 hour'`);
    await insert(2, 'dream-inline-2-def', 'paused', `now() - interval '1 hour'`);
    await insert(1, 'dream-inlin', 'waiting', 'now()');
    await insert(1, 'zeta', 'waiting', 'now()');
    await engine.executeRaw('ANALYZE minion_jobs');
    const { result, statements } = await recorded(e => listPrivateQueueHealth(e));
    const hoursAgo = (ms: number | null) => Math.round((Date.now() - ms!) / 3_600_000);
    expect(result.map(r => ({ ...r, birth_epoch_ms: hoursAgo(r.birth_epoch_ms), oldest_waiting_minutes: r.oldest_waiting_minutes === null ? null : Math.round(r.oldest_waiting_minutes) }))).toEqual([
      { queue: 'dream-inline-1-abc', source_id: 'mail', active_healthy: 1, waiting: 4, paused: 0, oldest_waiting_minutes: 180, birth_epoch_ms: 5 },
      { queue: 'dream-inline-2-def', source_id: null, active_healthy: 0, waiting: 0, paused: 2, oldest_waiting_minutes: null, birth_epoch_ms: 1 },
    ]);
    expect(statements).toHaveLength(1);
    expect(await read(statements[0]!)).toBeLessThan(2000);
  }, 180_000);

  test('more queues than the skip scan walks are still all reported', async () => {
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, queue, status, submission_authority)
       SELECT 'probe', 'dream-inline-9-' || lpad(g::text, 5, '0'), 'waiting', ${APP} FROM generate_series(1, 1100) g`);
    const rows = await listPrivateQueueHealth(engine);
    expect(rows).toHaveLength(1102);
    expect(rows.find(r => r.queue === 'dream-inline-9-01100')).toMatchObject({ waiting: 1, paused: 0 });
  }, 120_000);
});
