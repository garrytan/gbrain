/**
 * `gbrain status` finds the newest completed cycle without reading the job history.
 *
 * Protects: `buildCycleSnapshot` reads the newest week of finished jobs first, and reports the same cycles, including
 * when the newest one is older than that or has no finish time.
 * Fails when: each row is found with `ORDER BY finished_at DESC NULLS LAST` over the whole table, which no index serves.
 * Seams: none; the statements the call sends are re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildCycleSnapshot } from '../src/commands/status.ts';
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

for (const backend of testBackends()) describe(`status cycle snapshot on a long history (${backend})`, () => {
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

  const completed = (count: number, name: string, finished: string) => engine.executeRaw(
    `INSERT INTO minion_jobs (name, status, submission_authority, started_at, finished_at)
     SELECT $2, 'completed', ${APP}, ${finished} - interval '1 minute', ${finished} FROM generate_series(1, $1::int) g`, [count, name]);

  test('with a recent cycle, neither statement reads the history', async () => {
    await completed(30_000, 'sync', `now() - interval '30 days' - g * interval '1 minute'`);
    await completed(20, 'autopilot-cycle', `now() - interval '60 days' - g * interval '1 hour'`);
    await completed(1, 'autopilot-cycle', `now() - interval '3 hours'`);
    await completed(1, 'autopilot-global-maintenance', `now() - interval '1 hour'`);
    await engine.executeRaw('ANALYZE minion_jobs');
    const { result, statements } = await recorded(e => buildCycleSnapshot(e));
    expect(result.last_full?.name).toBe('autopilot-cycle');
    expect(Math.round((Date.now() - Date.parse(result.last_full!.finished_at!)) / 3_600_000)).toBe(3);
    expect(result.last_targeted?.name).toBe('autopilot-global-maintenance');
    const newest = statements.filter(s => s.text.includes('autopilot'));
    expect(newest).toHaveLength(2);
    for (const statement of newest) expect(await read(statement)).toBeLessThan(2000);
  }, 180_000);

  test('a cycle older than a week is still found', async () => {
    await engine.executeRaw(`DELETE FROM minion_jobs WHERE name LIKE 'autopilot-%' AND finished_at > now() - interval '7 days'`);
    const { result } = await recorded(e => buildCycleSnapshot(e));
    expect(result.last_full?.name).toBe('autopilot-cycle');
    expect(Math.round((Date.now() - Date.parse(result.last_full!.finished_at!)) / 86_400_000)).toBe(60);
    expect(result.last_targeted).toEqual(result.last_full);
  }, 120_000);

  test('a completed cycle with no finish time is reported only when no other exists', async () => {
    await engine.executeRaw(`INSERT INTO minion_jobs (name, status, submission_authority) VALUES ('autopilot-cycle', 'completed', ${APP})`);
    expect((await buildCycleSnapshot(engine)).last_full?.finished_at).not.toBeNull();
    await engine.executeRaw(`DELETE FROM minion_jobs WHERE name LIKE 'autopilot-%' AND finished_at IS NOT NULL`);
    expect((await buildCycleSnapshot(engine)).last_full).toMatchObject({ name: 'autopilot-cycle', finished_at: null });
  }, 120_000);

  test('no cycle at all reports none', async () => {
    await engine.executeRaw(`DELETE FROM minion_jobs WHERE name LIKE 'autopilot-%'`);
    expect(await buildCycleSnapshot(engine)).toMatchObject({ last_targeted: null });
  }, 120_000);
});
