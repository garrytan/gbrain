/**
 * Deleting a job looks up the rows that reference it through an index, in every table that references `minion_jobs`.
 *
 * Protects: `gbrain jobs prune`, `removeJob` and `remove_on_complete` cost a few index pages per deleted job.
 * Fails when: a column with a foreign key to `minion_jobs(id)` has no index an equality lookup can use. Postgres runs
 * that lookup once per deleted row for ON DELETE CASCADE and SET NULL, so a prune of N jobs scans the referencing
 * table N times and stops finishing inside the statement timeout as the tables grow. A new referencing column
 * without an index fails here too: the columns are read from the catalog.
 * Seams: none; sequential scans are disabled for the EXPLAIN, so the plan says whether a usable index exists.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode { 'Index Cond'?: string; 'Recheck Cond'?: string; Plans?: PlanNode[] }

function seeksOn(node: PlanNode, column: string): boolean {
  if (node['Index Cond']?.includes(column)) return true;
  return (node.Plans ?? []).some(child => seeksOn(child, column));
}

for (const backend of testBackends()) describe(`foreign keys to minion_jobs are indexed (${backend})`, () => {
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

  test('every referencing column is looked up by an index seek', async () => {
    const keys = await engine.executeRaw<{ tbl: string; col: string }>(
      `SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
         FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.contype = 'f' AND c.confrelid = 'minion_jobs'::regclass
          AND c.connamespace = current_schema()::regnamespace
        ORDER BY 1, 2`);
    expect(keys.length).toBeGreaterThanOrEqual(14);
    const unindexed: string[] = [];
    for (const { tbl, col } of keys) {
      const plan = await engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL enable_seqscan = off');
        const [row] = await tx.executeRaw<Record<string, unknown>>(`EXPLAIN (FORMAT JSON) SELECT 1 FROM ${tbl} WHERE ${col} = 1`);
        const raw = row['QUERY PLAN'];
        return ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan;
      });
      if (!seeksOn(plan, col)) unindexed.push(`${tbl}.${col}`);
    }
    expect(unindexed).toEqual([]);
  }, 120_000);

  test('a prune still cascades to the inbox and clears the logged job id', async () => {
    const [job] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (name, status, submission_authority, updated_at)
       VALUES ('probe', 'completed', '{"version":1,"kind":"application"}'::jsonb, now() - interval '90 days') RETURNING id`);
    await engine.executeRaw(`INSERT INTO minion_inbox (job_id, sender, payload) VALUES ($1, 'minions', '{"type":"child_done"}'::jsonb)`, [job!.id]);
    await engine.executeRaw(`INSERT INTO minion_budget_log (job_id, event_type, cents_delta) VALUES ($1, 'synthetic', 1)`, [job!.id]);
    expect(await new MinionQueue(engine).prune()).toBe(1);
    expect(await engine.executeRaw('SELECT id FROM minion_inbox')).toEqual([]);
    expect(await engine.executeRaw('SELECT job_id FROM minion_budget_log')).toEqual([{ job_id: null }]);
  }, 120_000);
});
