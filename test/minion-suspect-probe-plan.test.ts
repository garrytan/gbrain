/**
 * The worker's periodic "is a watchdog suspect overdue" probe does not read the backlog.
 *
 * Protects: `hasOverdueWatchdogSuspect` reads only the waiting jobs that carry the suspect mark.
 * Fails when: no partial index matches the mark (the migration is missing, or the statement builds the mark at run
 * time so the planner cannot prove the predicate). Every worker then reads every waiting job every few seconds.
 * Seams: none; the statement the call sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { WATCHDOG_SUSPECT_MARK } from '../src/core/minions/watchdog-attribution.ts';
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

for (const backend of testBackends()) describe(`watchdog suspect probe on a waiting backlog (${backend})`, () => {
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

  const probe = (e: BrainEngine, queue = 'default', names = ['probe'], waitMs = 60_000) => new MinionQueue(e).hasOverdueWatchdogSuspect(queue, names, waitMs);
  const mark = (id: number, updated: string) => engine.executeRaw(
    `UPDATE minion_jobs SET stacktrace = jsonb_build_array('synthetic frame', $2::text), updated_at = ${updated} WHERE id = $1`, [id, WATCHDOG_SUSPECT_MARK]);

  test('with no marked job, the backlog is not read', async () => {
    await engine.executeRaw(
      `INSERT INTO minion_jobs (id, name, status, submission_authority, stacktrace, updated_at)
       SELECT g, 'probe', 'waiting', ${APP}, jsonb_build_array('synthetic frame ' || g), now() - interval '1 hour' FROM generate_series(1, 20000) g`);
    await engine.executeRaw('ANALYZE minion_jobs');
    const { result, statements } = await recorded(e => probe(e));
    expect(result).toBe(false);
    expect(statements).toHaveLength(1);
    expect(await read(statements[0]!)).toBeLessThan(100);
  }, 180_000);

  test('a marked job counts once it has waited long enough, on its queue and for its name', async () => {
    await mark(17, 'now()');
    expect(await probe(engine)).toBe(false);
    await mark(17, `now() - interval '10 minutes'`);
    expect(await probe(engine)).toBe(true);
    expect(await probe(engine, 'default', ['probe'], 3_600_000)).toBe(false);
    expect(await probe(engine, 'shell')).toBe(false);
    expect(await probe(engine, 'default', ['sync'])).toBe(false);
    await engine.executeRaw(`UPDATE minion_jobs SET status = 'completed' WHERE id = 17`);
    expect(await probe(engine)).toBe(false);
  }, 120_000);
});
