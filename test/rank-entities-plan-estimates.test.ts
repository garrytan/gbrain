/**
 * rank_entities' statement keeps its row estimates near the size of the link table, and reads the readable pages a
 * bounded number of times.
 *
 * Protects: the tests against the `readable` CTE are semi-joins (`IN (SELECT id FROM readable)`), so the planner bounds
 * each estimate by the outer table, plans hash joins and streams the links once; and the remote origin check is the
 * same hashable test, so a remote ranking reads `readable` once rather than once per link with an origin.
 * Fails when: they are plain joins, or the origin check is a correlated EXISTS. A materialized CTE has no statistics,
 * so each `JOIN readable ... ON id = ...` multiplies the estimate: on a 160,000-page brain with 1.6M links the largest
 * estimate was 4x10^14 rows, the planner sorted the links on disk four times and spilled the edge aggregate (8.8 s,
 * against 3.8 s as semi-joins, same rows). The EXISTS inside the origin check's OR scanned `readable` per link: the
 * remote ranking of that brain did not finish in 60 s, against 4.0 s.
 * Seams: the statements are built as the operation builds them; the local one is EXPLAINed (FORMAT JSON) without
 * running it, the remote one under ANALYZE. The fixture is 6,000 pages and 12,000 links, two in three with an origin
 * page, so both costs show at test scale. PGLite runs Postgres 17, which carries column statistics out of a CTE and
 * plans master's statements within both bounds: the Postgres arm is the one that discriminates.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { rankEntitiesStatement } from '../src/core/engine-sql/graph-rank.ts';
import { RANK_ENTITIES_DEFAULT_LIMIT, RANK_ENTITIES_FOLDED_CAP } from '../src/core/ops/graph-rank.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { testBackends } from './helpers/test-backends.ts';

const NOTES = 4000, PEOPLE = 2000, PER_NOTE = 3;
interface PlanNode {
  'Node Type': string; 'Plan Rows': number; 'CTE Name'?: string;
  'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[];
}
const largestEstimate = (node: PlanNode): number => Math.max(node['Plan Rows'], ...(node.Plans ?? []).map(largestEstimate));
const planOf = (raw: unknown) => (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
const statementOpts = { direction: 'in', types: { types: ['person'], per_source: [] }, includeMentions: false,
  limit: RANK_ENTITIES_DEFAULT_LIMIT, foldedCap: RANK_ENTITIES_FOLDED_CAP };

for (const backend of testBackends()) describe(`rank_entities plan estimates (${backend})`, () => {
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
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version)
      SELECT CASE WHEN i < ${PEOPLE} THEN 'people/example-' ELSE 'notes/example-' END || lpad(i::text, 4, '0'), 'default',
             CASE WHEN i < ${PEOPLE} THEN 'person' ELSE 'note' END, 'Example ' || i, 'Synthetic body ' || i, '{}'::jsonb,
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(0, ${PEOPLE + NOTES - 1}) i`);
    // Each note names PER_NOTE people; person k is named by more notes the smaller k is. Two links in three carry the
    // note as their origin page, as links extracted from a page's text do.
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id)
      SELECT n.id, p.id, 'references', 'manual', CASE WHEN k % 2 = 0 THEN n.id END
        FROM pages n CROSS JOIN generate_series(0, ${PER_NOTE - 1}) k
        JOIN pages p ON p.slug = 'people/example-' || lpad((((substring(n.slug from 15)::int * 7 + k * 13) % ${PEOPLE}) * ((k % 3) + 1) % ${PEOPLE})::text, 4, '0')
       WHERE n.slug LIKE 'notes/%'
      ON CONFLICT DO NOTHING`);
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE links');
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('no node of the plan is estimated at more than ten times the links', async () => {
    const [{ n }] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM links');
    expect(n).toBeGreaterThan(10_000);
    const { text, params } = rankEntitiesStatement(statementOpts as Parameters<typeof rankEntitiesStatement>[0]);
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${text}`, params as unknown[]);
    expect(largestEstimate(planOf(row!['QUERY PLAN'])[0]!.Plan)).toBeLessThanOrEqual(10 * n);
  }, 60_000);

  test('a remote ranking reads the readable pages a bounded number of times, not once per link with an origin', async () => {
    const [{ pages }] = await engine.executeRaw<{ pages: number }>('SELECT count(*)::int AS pages FROM pages');
    const [{ origins }] = await engine.executeRaw<{ origins: number }>('SELECT count(*)::int AS origins FROM links WHERE origin_page_id IS NOT NULL');
    expect(origins).toBeGreaterThan(5_000);
    const { text, params } = rankEntitiesStatement({ ...statementOpts, sourceIds: ['default'], remote: { excludePrivate: true } } as Parameters<typeof rankEntitiesStatement>[0]);
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params as unknown[]);
    // Rows a CTE scan visits: the ones it returns plus the ones its filter drops, per loop, times its loops.
    let visited = 0;
    const walk = (n: PlanNode) => {
      if (n['Node Type'] === 'CTE Scan' && n['CTE Name'] === 'readable') {
        visited += ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0)) * (n['Actual Loops'] ?? 0);
      }
      for (const c of n.Plans ?? []) walk(c);
    };
    walk(planOf(row!['QUERY PLAN'])[0]!.Plan);
    expect(visited).toBeGreaterThan(0);
    expect(visited, 'rows read from readable').toBeLessThanOrEqual(20 * pages);
  }, 120_000);

  test('ranks the most named person first with its inbound count', async () => {
    const [top] = await engine.executeRaw<{ slug: string; n: number }>(`SELECT p.slug, count(DISTINCT l.from_page_id)::int AS n
      FROM links l JOIN pages p ON p.id = l.to_page_id GROUP BY p.slug ORDER BY n DESC, p.slug COLLATE "C" LIMIT 1`);
    const op = operations.find(o => o.name === 'rank_entities')!;
    const ctx = { engine, config: {}, logger: { info: () => {}, warn: () => {}, error: () => {} }, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
    const out = await op.handler(ctx, { types: ['person'] }) as { entities: Array<{ slug: string; inbound: number }> };
    expect(out.entities[0]).toMatchObject({ slug: top!.slug, inbound: top!.n });
  }, 60_000);
});
