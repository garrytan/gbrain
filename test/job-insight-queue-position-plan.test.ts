/**
 * The queue position of a page of waiting jobs is computed in one pass over the waiting rows.
 *
 * Protects: `describeJobs` (get_job, list_jobs) reads each waiting row of a queue a bounded number of times however
 * many waiting jobs it describes, and reports how many waiting jobs are ahead of each one.
 * Fails when: the position is a correlated count per described job. A list_jobs page of 50 jobs over a backlog of W
 * waiting jobs then reads up to 50 x W rows in one statement.
 * Seams: none; the statement the call sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { describeJobs } from '../src/core/minions/job-insight.ts';
import { rowToMinionJob, type MinionJob } from '../src/core/minions/types.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

const WAITING = 3000;
const PAGE = 50;

function rowsRead(node: PlanNode): number {
  const own = node['Relation Name'] === 'minion_jobs'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1)
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0);
}

for (const backend of testBackends()) describe(`queue position of waiting jobs (${backend})`, () => {
  let engine: BrainEngine;
  let page: MinionJob[];
  let other: MinionJob;
  const expected = new Map<number, number>();

  const insert = (queue: string, count: number) => engine.executeRaw(
    `INSERT INTO minion_jobs (name, queue, status, priority, submission_authority, created_at)
     SELECT 'probe', $1, 'waiting', g % 3, '{"version":1,"kind":"application"}'::jsonb,
            now() - interval '1 day' + (g / 7) * interval '1 second'
       FROM generate_series(1, $2::int) g`, [queue, count]);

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
    await insert('default', WAITING);
    await insert('other', 40);
    await engine.executeRaw('ANALYZE minion_jobs');
    // The reference order, computed here: priority, then submission time, then id (ties on created_at are seeded).
    const all = (await engine.executeRaw<Record<string, unknown>>(
      `SELECT * FROM minion_jobs WHERE status = 'waiting' ORDER BY priority, created_at, id`)).map(rowToMinionJob);
    const seen: Record<string, number> = {};
    for (const job of all) {
      expected.set(job.id, seen[job.queue] ?? 0);
      seen[job.queue] = (seen[job.queue] ?? 0) + 1;
    }
    const inDefault = all.filter(j => j.queue === 'default');
    page = inDefault.slice(-PAGE);
    other = all.filter(j => j.queue === 'other').at(-1)!;
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  async function describeRecording(jobs: MinionJob[]) {
    const statements: Array<{ text: string; params: unknown[] }> = [];
    const recording = new Proxy(engine, {
      get(target, property) {
        if (property === 'executeRaw') return (text: string, params?: unknown[]) => {
          statements.push({ text, params: params ?? [] });
          return target.executeRaw(text, params);
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const insight = await describeJobs(recording, jobs);
    return { insight, position: statements.find(s => /\bahead\b/.test(s.text)) };
  }

  const positionsOf = (insight: Awaited<ReturnType<typeof describeJobs>>, jobs: MinionJob[]) =>
    jobs.map(job => ([insight.get(job.id)!.blocked_by].flat() as Array<{ kind: string; ahead?: number } | null>)
      .find(reason => reason?.kind === 'queue')?.ahead);

  test('a page of waiting jobs reads the backlog a bounded number of times', async () => {
    const { position } = await describeRecording(page);
    expect(position).toBeDefined();
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${position!.text}`, position!.params);
    const raw = row['QUERY PLAN'];
    const plan = ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan;
    expect(rowsRead(plan)).toBeLessThan(3 * WAITING);
  }, 120_000);

  test('each job reports how many waiting jobs of its queue are ahead of it', async () => {
    const jobs = [...page, other];
    const { insight } = await describeRecording(jobs);
    expect(positionsOf(insight, jobs)).toEqual(jobs.map(job => expected.get(job.id)));
  }, 120_000);

  test('one job alone reports the same position', async () => {
    for (const job of [page[0]!, other]) {
      expect(positionsOf((await describeRecording([job])).insight, [job])).toEqual([expected.get(job.id)]);
    }
  }, 120_000);

  test('a job claimed since it was read still counts the waiting jobs ahead of it', async () => {
    const claimed = page[10]!;
    await engine.executeRaw(
      `UPDATE minion_jobs SET status = 'active', claim_generation = claim_generation + 1, lock_token = 'synthetic', lock_until = now() + interval '1 hour' WHERE id = $1`, [claimed.id]);
    const jobs = [claimed, page[20]!];
    const { insight } = await describeRecording(jobs);
    expect(positionsOf(insight, jobs)).toEqual([expected.get(claimed.id), expected.get(page[20]!.id)! - 1]);
  }, 120_000);
});
