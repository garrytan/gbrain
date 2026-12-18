/**
 * `takes_list` finds one page's takes without reading every take, also once Postgres plans its statement generically,
 * and its since_date sorts, since cutoff and unknown sort keep their rows and order.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: listing one page's takes for a remote caller reads that page's takes on a generic plan as on a custom one; `sortBy:
 *     'since_date'` (newest and oldest first), `sinceOnOrBefore` and an unknown `sortBy` return the rows they returned.
 *  2. Regression: every filter was written as `$n IS NULL OR column = $n` and the sort as CASEs over a parameter, so one
 *     statement served every call. Postgres switches a prepared statement to a generic plan after five executions on a
 *     connection. For a remote caller (privacy filters and a holder allow-list) that plan found a page's takes by
 *     reading every take: on 300,000 takes, 249 ms instead of 4. The generic-plan test fails on master.
 *  3. Existing coverage: the takes tests check rows of the page, holder, kind, active, resolved, allow-list and weight
 *     filters on custom plans; none forces a generic plan, and none sorts by since_date, cuts at a since date or passes
 *     an unknown sort, which the statement now spells out.
 *  4. Seam: none. The statement is recorded from `listTakes` through the engine's executor, then prepared and explained
 *     with `plan_cache_mode = force_generic_plan`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine, TakeBatchInput } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { testBackends } from './helpers/test-backends.ts';

const PAGES = 400, PER_PAGE = 50;
interface Captured { text: string; params: unknown[] }
interface PlanNode { 'Relation Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[] }

/** An engine whose SQL executor records every statement it runs. */
function recording(engine: BrainEngine, into: Captured[]): BrainEngine {
  const record = (ex: SqlExecutor): SqlExecutor => ({
    ...ex,
    run: ((fragment: Parameters<SqlExecutor['run']>[0], opts?: unknown) => {
      into.push(renderFragment(fragment) as Captured);
      return (ex.run as (f: unknown, o?: unknown) => unknown)(fragment, opts);
    }) as SqlExecutor['run'],
  });
  const spy = Object.create(engine);
  const getter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(engine), 'engineSql')?.get;
  if (getter) Object.defineProperty(spy, 'engineSql', { get() { return record(getter.call(this)); } });
  return spy as BrainEngine;
}

/** A parameter value as an SQL literal, for EXECUTE (the values here are the test's own). */
function literal(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (Array.isArray(v)) return `ARRAY[${v.map(literal).join(', ')}]::text[]`;
  return `'${String(v).replace(/'/g, "''")}'`;
}

/** Rows each scan of `takes` read: returned plus filtered out, times its loops. */
function takesRowsRead(node: PlanNode): number {
  const own = node['Relation Name'] === 'takes'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 0) : 0;
  return own + (node.Plans ?? []).reduce((sum, c) => sum + takesRowsRead(c), 0);
}

const sinceOf = (p: number, k: number) => (k % 13 === 0 ? undefined
  : k % 7 === 0 ? `2025-${String(1 + (p + k) % 12).padStart(2, '0')}`
  : `2025-${String(1 + (p * 3 + k) % 12).padStart(2, '0')}-${String(1 + (p + k * 5) % 28).padStart(2, '0')}`);

for (const backend of testBackends()) describe(`takes_list on a generic plan (${backend})`, () => {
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
      SELECT 'companies/example-' || lpad(i::text, 4, '0'), 'default', 'company', 'Example ' || i, 'Synthetic body ' || i, '{}'::jsonb,
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(0, ${PAGES - 1}) i`);
    const pages = await engine.executeRaw<{ id: number; slug: string }>(`SELECT id, slug FROM pages ORDER BY slug`);
    const rows: TakeBatchInput[] = [];
    pages.forEach((page, p) => {
      for (let k = 1; k <= PER_PAGE; k++) {
        rows.push({ page_id: page.id, row_num: k, claim: `Synthetic claim ${p}-${k}`, kind: (['fact', 'take', 'bet', 'hunch'] as const)[k % 4]!,
          holder: k % 5 === 0 ? 'brain' : 'world', weight: ((p * 7 + k * 3) % 11) / 10, since_date: sinceOf(p, k), active: k % 10 !== 4 });
      }
    });
    for (let i = 0; i < rows.length; i += 2000) await engine.addTakesBatch(rows.slice(i, i + 2000));
    // Since dates in no ISO form are kept by a cutoff; a writer may store them.
    await engine.executeRaw(`UPDATE takes SET since_date = 'spring 2025' WHERE row_num IN (11, 22)`);
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE takes');
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('one page is listed by reading its takes, also on a generic plan', async () => {
    const slug = 'companies/example-0123';
    const captured: Captured[] = [];
    // The options a remote caller's takes_list sends (readPolicyOpts and the token's holder allow-list).
    const listed = await recording(engine, captured).listTakes({ page_slug: slug, excludePrivate: true, takesHoldersAllowList: ['world'], sourceIds: ['default'] });
    expect(listed.length).toBeGreaterThan(30);
    const statement = captured.find(c => /FROM takes t/.test(c.text));
    expect(statement).toBeDefined();
    const read = await engine.transaction(async tx => {
      await tx.executeRaw(`PREPARE takes_list_probe AS ${statement!.text}`);
      try {
        await tx.executeRaw(`SET LOCAL plan_cache_mode = force_generic_plan`);
        const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(
          `EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE takes_list_probe(${statement!.params.map(literal).join(', ')})`);
        const raw = row!['QUERY PLAN'];
        const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
        return takesRowsRead(plan[0]!.Plan);
      } finally {
        await tx.executeRaw('DEALLOCATE takes_list_probe');
      }
    });
    expect(read, 'takes rows read for one page').toBeLessThanOrEqual(5 * PER_PAGE);
  }, 60_000);

  test('since_date sorts, a since cutoff and an unknown sort keep their rows and order', async () => {
    const [{ id: pageId }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'companies/example-0042'`);
    const ids = (rows: Array<{ id: number | string }>) => rows.map(r => Number(r.id));
    const expected = async (order: string) => ids(await engine.executeRaw<{ id: number }>(
      `SELECT t.id FROM takes t WHERE t.page_id = $1 AND t.active ORDER BY ${order} LIMIT 100`, [pageId]));
    expect(ids(await engine.listTakes({ page_id: pageId, sortBy: 'since_date' })))
      .toEqual(await expected('t.since_date DESC NULLS LAST, t.id DESC'));
    expect(ids(await engine.listTakes({ page_id: pageId, sortBy: 'since_date', oldestFirst: true })))
      .toEqual(await expected('t.since_date ASC NULLS LAST, t.id DESC'));
    expect(ids(await engine.listTakes({ page_id: pageId, sortBy: 'rank' as never }))).toEqual(await expected('t.id DESC'));

    const all = await engine.executeRaw<{ id: number; since_date: string | null }>(`SELECT id, since_date FROM takes WHERE page_id = $1 AND active`, [pageId]);
    const cutoff = '2025-06-15';
    const kept = all.filter(r => r.since_date !== null
      && !(/^\d{4}-\d{2}(-\d{2})?$/.test(r.since_date) && (r.since_date.length === 7 ? `${r.since_date}-15` : r.since_date) > cutoff));
    expect(kept.some(r => r.since_date === 'spring 2025')).toBe(true);
    const listed = ids(await engine.listTakes({ page_id: pageId, sinceOnOrBefore: cutoff, limit: 500 }));
    expect([...listed].sort((a, b) => a - b)).toEqual(kept.map(r => Number(r.id)).sort((a, b) => a - b));
  }, 60_000);
});
