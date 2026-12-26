import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { unscopedExecutor } from '../src/core/engine-sql/brands.ts';
import { pgliteExecutor } from '../src/core/engine-sql/dialect-pglite.ts';
import { sqlFragment } from '../src/core/engine-sql/fragment.ts';
import { findOrphanPages } from '../src/core/engine-sql/links.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const pages = 1250;
const targets = 200;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await resetPgliteState(engine);
  await engine.executeRaw(`
    INSERT INTO pages (id, slug, type, title, compiled_truth)
    SELECT n, 'notes/page-' || n, 'note', 'Page ' || n, ''
    FROM generate_series(1, $1::int) n`, [pages]);
  // Each page links to three of the same set of targets. Every target is reachable.
  await engine.executeRaw(`
    INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
    SELECT p.id, t.id, 'mentions', 'markdown'
    FROM pages p CROSS JOIN generate_series(0, 2) k
    JOIN pages t ON t.id = 1 + (p.id * 7 + k * 31) % $1::int
    WHERE p.id <> t.id`, [targets]);
  await engine.executeRaw('ANALYZE');
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

interface PlanNode {
  'Actual Rows': number;
  'Rows Removed by Join Filter'?: number;
  'Actual Loops': number;
  Plans?: PlanNode[];
}

function discardedPairs(node: PlanNode): number {
  return (node['Rows Removed by Join Filter'] ?? 0) * node['Actual Loops']
    + (node.Plans ?? []).reduce((sum, child) => sum + discardedPairs(child), 0);
}

for (const mode of ['islanded', 'inbound'] as const) {
  test(`scoped ${mode} orphan scan avoids comparing each page with every link`, async () => {
    const exec = pgliteExecutor(engine.db);
    const record = spyOn(exec, 'run').mockResolvedValue({ rows: [], affectedRows: 0 });
    await findOrphanPages(unscopedExecutor(exec, 'explain the orphan query'), {
      mode, sourceIds: ['default'], scopeInbound: true, excludePrivate: true,
    });
    const [[statement]] = record.mock.calls;
    record.mockRestore();
    const { rows } = await exec.run<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
      sqlFragment`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement}`);
    const plan = rows[0]['QUERY PLAN'][0].Plan;
    expect(plan['Actual Rows']).toBe(mode === 'inbound' ? pages - targets : 0);
    // Allow multiple comparisons per edge, well below a pages × links scan.
    expect(discardedPairs(plan)).toBeLessThan(25 * pages * 3);
  }, 120_000);
}
