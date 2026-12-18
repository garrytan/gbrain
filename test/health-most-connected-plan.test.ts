/**
 * getHealth's `most_connected` counts link endpoints per page in one pass over links.
 *
 * Protects: the degree of an entity page (links out to a live page plus links in from one, a self-link once) comes
 * from one pass over links that joins the other endpoint; no per-link primary-key probe of the other endpoint runs
 * while five or more entity pages have a counted link. The top five match a count made here from the fixture, also
 * when fewer than five entities are linked and pages without a counted link fill the list.
 * Fails when: the statement probes the other endpoint with a scalar subquery per link row. On a 160,000-page brain
 * with 1.6M links that took 3.6-4.0 s, against 0.55 s counted per page.
 * Seams: the statement getHealth sends is recorded through the engine's executor and re-run under
 * EXPLAIN (ANALYZE, FORMAT JSON); a SubPlan node with Actual Loops > 0 is a probe that ran.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

interface Captured { text: string; params: unknown[] }
interface PlanNode { 'Node Type': string; 'Parent Relationship'?: string; 'Actual Loops'?: number; Plans?: PlanNode[] }

/** An engine whose SQL executors record every statement they run. */
function recording(engine: BrainEngine, into: Captured[]): BrainEngine {
  const record = (ex: SqlExecutor): SqlExecutor => ({
    ...ex,
    run: ((fragment: Parameters<SqlExecutor['run']>[0], opts?: unknown) => {
      into.push(renderFragment(fragment) as Captured);
      return (ex.run as (f: unknown, o?: unknown) => unknown)(fragment, opts);
    }) as SqlExecutor['run'],
  });
  const spy = Object.create(engine);
  const proto = Object.getPrototypeOf(engine);
  const getter = Object.getOwnPropertyDescriptor(proto, 'engineSql')?.get;
  if (getter) Object.defineProperty(spy, 'engineSql', { get() { return record(getter.call(this)); } });
  const on = proto.engineSqlOn as ((conn: unknown) => SqlExecutor) | undefined;
  if (typeof on === 'function') spy.engineSqlOn = function (conn: unknown) { return record(on.call(this, conn)); };
  return spy as BrainEngine;
}

const PAGES: Array<{ slug: string; type: string; deleted?: boolean }> = [
  ...Array.from({ length: 10 }, (_, i) => ({ slug: `people/example-${i}`, type: 'person' })),
  ...Array.from({ length: 3 }, (_, i) => ({ slug: `companies/example-${i}`, type: 'company' })),
  ...Array.from({ length: 20 }, (_, i) => ({ slug: `notes/example-${i}`, type: 'note' })),
  { slug: 'people/example-gone', type: 'person', deleted: true },
  { slug: 'notes/example-gone', type: 'note', deleted: true },
];
const MANY: Array<[string, string]> = [
  ...Array.from({ length: 20 }, (_, i) => [`notes/example-${i}`, `people/example-${i % 10}`] as [string, string]),
  ...Array.from({ length: 20 }, (_, i) => [`notes/example-${i}`, `people/example-${(i * 3 + 1) % 10}`] as [string, string]),
  ...Array.from({ length: 20 }, (_, i) => [`notes/example-${i}`, `companies/example-${i % 3}`] as [string, string]),
  ['people/example-0', 'people/example-0'],
  ['people/example-1', 'people/example-gone'],
  ['notes/example-gone', 'people/example-2'],
  ['people/example-3', 'companies/example-0'],
];
const FEW: Array<[string, string]> = [
  ['notes/example-0', 'people/example-5'],
  ['notes/example-1', 'people/example-5'],
  ['notes/example-2', 'companies/example-1'],
  ['people/example-0', 'people/example-0'],
  ['notes/example-gone', 'people/example-6'],
];

/** The expected top five, counted from the fixture. */
function expectedTop(links: Array<[string, string]>): Array<{ slug: string; link_count: number }> {
  const live = new Set(PAGES.filter(p => !p.deleted).map(p => p.slug));
  const entities = PAGES.filter(p => !p.deleted && (p.type === 'person' || p.type === 'company')).map(p => p.slug);
  const unique = [...new Map(links.map(l => [l.join('>'), l])).values()];
  const degree = (e: string) => unique.filter(([f, t]) => f === e && live.has(t)).length
    + unique.filter(([f, t]) => t === e && f !== t && live.has(f)).length;
  return entities.map(slug => ({ slug, link_count: degree(slug) }))
    .sort((a, b) => b.link_count - a.link_count || (a.slug < b.slug ? -1 : 1))
    .slice(0, 5);
}

for (const backend of testBackends()) describe(`getHealth most_connected (${backend})`, () => {
  let engine: BrainEngine;

  async function setLinks(links: Array<[string, string]>) {
    await engine.executeRaw('DELETE FROM links');
    const values = links.map(([f, t]) => `('${f}', '${t}')`).join(', ');
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
      SELECT f.id, t.id, 'references', 'manual' FROM (VALUES ${values}) v(f, t)
        JOIN pages f ON f.slug = v.f AND f.source_id = 'default'
        JOIN pages t ON t.slug = v.t AND t.source_id = 'default'
      ON CONFLICT DO NOTHING`);
    await engine.executeRaw('ANALYZE links');
  }

  async function mostConnected(): Promise<{ top: Array<{ slug: string; link_count: number }>; statement: Captured }> {
    const captured: Captured[] = [];
    const health = await recording(engine, captured).getHealth();
    const statement = captured.find(c => /ORDER BY link_count DESC/.test(c.text));
    expect(statement, 'getHealth sent no most_connected statement').toBeDefined();
    return { top: health.most_connected, statement: statement! };
  }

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
    const values = PAGES.map(p => `('${p.slug}', '${p.type}', ${p.deleted ? 'now()' : 'NULL::timestamptz'})`).join(', ');
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version, deleted_at)
      SELECT v.slug, 'default', v.type, v.slug, 'Synthetic page.', '{}'::jsonb,
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4, v.deleted_at
        FROM (VALUES ${values}) v(slug, type, deleted_at)`);
    await engine.executeRaw('ANALYZE pages');
  }, 120_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('with five or more linked entities, the top five match the fixture and no per-link probe runs', async () => {
    await setLinks(MANY);
    const { top, statement } = await mostConnected();
    expect(top).toEqual(expectedTop(MANY));
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.params);
    const raw = row!['QUERY PLAN'];
    const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
    const ran: string[] = [];
    const walk = (n: PlanNode, inSubPlan: boolean) => {
      const sub = inSubPlan || n['Parent Relationship'] === 'SubPlan';
      if (sub && (n['Actual Loops'] ?? 0) > 0) ran.push(`${n['Node Type']} x${n['Actual Loops']}`);
      for (const c of n.Plans ?? []) walk(c, sub);
    };
    walk(plan[0]!.Plan, false);
    expect(ran, 'per-row subqueries that ran in most_connected').toEqual([]);
  }, 60_000);

  test('with fewer than five linked entities, entities without a counted link fill the list by slug', async () => {
    await setLinks(FEW);
    const { top } = await mostConnected();
    expect(top).toEqual(expectedTop(FEW));
    expect(top.filter(r => r.link_count === 0).length).toBe(2);
  }, 60_000);
});
