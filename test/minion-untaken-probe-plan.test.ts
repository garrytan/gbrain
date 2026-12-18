/**
 * The "nobody is running these jobs" probe does not read a queue's history.
 *
 * Protects: `untakenWaitingJobs` looks for a recent start among the jobs touched recently, and still reports a queue
 * exactly when it has an old waiting job, no live lock and no job started within the threshold.
 * Fails when: the probe is one NOT EXISTS with an OR on `started_at`, which reads every job the queue ever ran to
 * conclude that none started recently.
 * Seams: none; the statement the call sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { untakenWaitingJobs } from '../src/core/minions/no-worker.ts';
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

for (const backend of testBackends()) describe(`untaken probe on a long history (${backend})`, () => {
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

  const insert = (count: number, name: string, status: string, started: string, updated: string, lock = 'NULL') => engine.executeRaw(
    `INSERT INTO minion_jobs (name, status, submission_authority, started_at, updated_at, lock_until)
     SELECT $2, $3, ${APP}, ${started}, ${updated}, ${lock} FROM generate_series(1, $1::int) g RETURNING id`, [count, name, status]);
  const probe = () => untakenWaitingJobs(engine, 'facts-absorb');

  test('an unserved queue is reported without reading its history', async () => {
    await insert(30_000, 'sync', 'completed', `now() - interval '3 days' - g * interval '1 minute'`, `now() - interval '3 days' - g * interval '1 minute'`);
    await insert(4, 'facts-absorb', 'waiting', 'NULL', `now() - interval '5 hours'`);
    await engine.executeRaw('ANALYZE minion_jobs');
    const { result, statements } = await recorded(e => untakenWaitingJobs(e, 'facts-absorb'));
    expect(result).toMatchObject({ queue: 'default', waiting: 4 });
    expect(statements).toHaveLength(1);
    expect(await read(statements[0]!)).toBeLessThan(2000);
  }, 180_000);

  for (const [what, status, started, updated, lock, served] of [
    ['an active job with a live lock', 'active', `now() - interval '3 days'`, `now() - interval '3 days'`, `now() + interval '1 hour'`, true],
    ['an active job whose lock expired days ago', 'active', `now() - interval '3 days'`, `now() - interval '3 days'`, `now() - interval '2 days'`, false],
    ['a job started and completed in the last hour', 'completed', `now() - interval '20 minutes'`, `now() - interval '10 minutes'`, 'NULL', true],
    ['a job started and failed in the last hour', 'failed', `now() - interval '20 minutes'`, `now() - interval '19 minutes'`, 'NULL', true],
    ['a parent that started in the last hour and waits for children', 'waiting-children', `now() - interval '50 minutes'`, `now() - interval '50 minutes'`, 'NULL', true],
    ['a paused job started in the last hour', 'paused', `now() - interval '50 minutes'`, `now() - interval '50 minutes'`, 'NULL', true],
    ['an old job touched just now', 'completed', `now() - interval '3 days'`, 'now()', 'NULL', false],
  ] as const) {
    test(`${what} ${served ? 'counts as served' : 'does not count as served'}`, async () => {
      const [job] = await insert(1, 'other', status, started, updated, lock) as Array<{ id: number }>;
      try {
        if (served) expect(await probe()).toBeNull();
        else expect(await probe()).toMatchObject({ queue: 'default', waiting: 4 });
      } finally {
        await engine.executeRaw('DELETE FROM minion_jobs WHERE id = $1', [job!.id]);
      }
    }, 120_000);
  }
});
