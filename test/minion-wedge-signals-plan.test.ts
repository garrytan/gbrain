/**
 * The per-queue wedge reads (supervisor health tick, `gbrain jobs stats`, get_job_stats) do not read a queue's history.
 *
 * Protects: `readWedgeSignals` and the wedge statement of `MinionQueue.getStats` cost what the queue's live jobs cost:
 * the counts come from the live statuses and the last completion from the newest end of (queue, status, updated_at).
 * Fails when: the signals are FILTER aggregates over `WHERE queue = $1`. Every completed job the queue ever ran is
 * then read on each tick, on the default queue the whole table.
 * Seams: none; the statements the calls send are re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { readWedgeSignals } from '../src/core/engine-sql/jobs-health.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

const HISTORY = 30_000;

function rowsRead(node: PlanNode): number {
  const own = node['Relation Name'] === 'minion_jobs'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1)
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0);
}

for (const backend of testBackends()) describe(`wedge reads on a queue with a long history (${backend})`, () => {
  let engine: BrainEngine;

  const insert = (count: number, name: string, status: string, updated: string, extra: { lock?: string; delay?: string; queue?: string } = {}) => engine.executeRaw(
    `INSERT INTO minion_jobs (name, queue, status, submission_authority, lock_until, delay_until, updated_at)
     SELECT $2, '${extra.queue ?? 'default'}', $3, '{"version":1,"kind":"application"}'::jsonb, ${extra.lock ?? 'NULL'}, ${extra.delay ?? 'NULL'}, ${updated}
       FROM generate_series(1, $1::int) g`, [count, name, status]);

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
    await insert(HISTORY, 'sync', 'completed', `timestamptz '2026-01-01' + g * interval '1 minute'`);
    await insert(300, 'sync', 'failed', `timestamptz '2026-01-01'`);
    await insert(1, 'unhandled', 'completed', `timestamptz '2027-06-01'`);
    await insert(1, 'sync', 'completed', `timestamptz '2027-05-01'`);
    await insert(1, 'sync', 'completed', `timestamptz '2028-01-01'`, { queue: 'other' });
    await insert(7, 'sync', 'waiting', 'now()');
    await insert(2, 'unhandled', 'waiting', 'now()');
    await insert(3, 'sync', 'delayed', 'now()', { delay: `now() - interval '1 hour'` });
    await insert(4, 'sync', 'delayed', 'now()', { delay: `now() + interval '1 hour'` });
    await insert(2, 'sync', 'active', 'now()', { lock: `now() - interval '1 hour'` });
    await insert(5, 'sync', 'active', 'now()', { lock: `now() + interval '1 hour'` });
    await engine.executeRaw('ANALYZE minion_jobs');
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  function recording() {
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
    return { proxy, wedge: () => statements.find(s => /active_healthy/.test(s.text) && /\blast_completed\b/.test(s.text))! };
  }

  async function read(statement: { text: string; params: unknown[] }): Promise<number> {
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.params);
    const raw = row['QUERY PLAN'];
    return rowsRead(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan);
  }

  test('the supervisor signals are unchanged and do not read the history', async () => {
    const { proxy, wedge } = recording();
    expect(await readWedgeSignals(proxy, 'default', ['sync'])).toEqual({
      stalled: 2, activeHealthy: 5, waiting: 9, waitingClaimable: 10,
      lastCompleted: new Date('2027-06-01'), lastCompletedClaimable: new Date('2027-05-01'),
    });
    expect(await read(wedge())).toBeLessThan(1000);
  }, 120_000);

  test('a queue with no jobs reports zeros and no completion', async () => {
    expect(await readWedgeSignals(engine, 'empty', ['sync'])).toEqual({
      stalled: 0, activeHealthy: 0, waiting: 0, waitingClaimable: 0, lastCompleted: null, lastCompletedClaimable: null,
    });
  }, 120_000);

  test('the wedge line of jobs stats is unchanged and does not read the history', async () => {
    const { proxy, wedge } = recording();
    const stats = await new MinionQueue(proxy).getStats({ queue: 'default' });
    expect(stats.wedge).toMatchObject({ queue: 'default', active_healthy: 5, waiting: 9 });
    expect(new Date(stats.wedge.last_completed_at!)).toEqual(new Date('2027-06-01'));
    expect(await read(wedge())).toBeLessThan(1000);
  }, 120_000);
});
