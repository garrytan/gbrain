/**
 * The claim gate does not read the backlog.
 *
 * Protects: `assertNoUnreviewedJobs`, which the worker runs before every promotion, claim and stall sweep, reads only
 * the live jobs that need review, and still refuses when one exists.
 * Fails when: no index matches `UNREVIEWED_LIVE_JOBS_WHERE` (the migration is missing, or the predicate changed without
 * a new index). Every call then reads every waiting job to return no rows, twice per job a worker runs.
 * Seams: none; the statement the call sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { assertNoUnreviewedJobs } from '../src/core/minions/submission-authority.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

const BACKLOG = 20_000;

function rowsRead(node: PlanNode): number {
  const own = node['Relation Name'] === 'minion_jobs'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1)
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0);
}

for (const backend of testBackends()) describe(`claim gate on a waiting backlog (${backend})`, () => {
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
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, submission_authority)
       SELECT 'probe', (ARRAY['waiting', 'waiting', 'waiting', 'delayed', 'paused', 'completed'])[1 + g % 6], '{"version":1,"kind":"application"}'::jsonb
         FROM generate_series(1, $1::int) g`, [BACKLOG]);
    await engine.executeRaw('ANALYZE minion_jobs');
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('with every live job authorized, the gate passes without reading them', async () => {
    const statements: string[] = [];
    const proxy = new Proxy(engine, {
      get(target, property) {
        if (property === 'executeRaw') return (text: string, params?: unknown[]) => {
          statements.push(text);
          return target.executeRaw(text, params);
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await assertNoUnreviewedJobs(proxy);
    expect(statements).toHaveLength(1);
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statements[0]}`);
    const raw = row['QUERY PLAN'];
    expect(rowsRead(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan)).toBeLessThan(100);
  }, 120_000);

  test('a finished job without authority does not block workers', async () => {
    await engine.executeRaw(`UPDATE minion_jobs SET submission_authority = NULL WHERE id = (SELECT min(id) FROM minion_jobs WHERE status = 'completed')`);
    await assertNoUnreviewedJobs(engine);
  }, 120_000);

  for (const status of ['waiting', 'delayed', 'paused']) {
    test(`a ${status} job without authority blocks workers`, async () => {
      const [job] = await engine.executeRaw<{ id: number }>(
        `UPDATE minion_jobs SET submission_authority = NULL WHERE id = (SELECT max(id) FROM minion_jobs WHERE status = $1) RETURNING id`, [status]);
      await expect(assertNoUnreviewedJobs(engine)).rejects.toThrow(/1 legacy jobs have missing or unsupported authority/);
      await engine.executeRaw(`UPDATE minion_jobs SET submission_authority = '{"version":1,"kind":"application"}'::jsonb WHERE id = $1`, [job!.id]);
      await assertNoUnreviewedJobs(engine);
    }, 120_000);
  }
});
