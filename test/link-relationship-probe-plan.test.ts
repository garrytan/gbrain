/**
 * The `link_relationships` probe of link reads stays a primary-key probe on a page many edges point at.
 *
 * Protects: `relationshipFilterSql` and `temporalLinkJoinSql` cost a few index pages per edge, whatever the target's
 * in-degree, and keep their results.
 * Fails when: the probe compares `to_page_id` by plain equality. `link_relationships_to_idx` (to_page_id, link_type,
 * scope) then matches it, is preferred as the smaller index, and cannot seek on `from_page_id`, so every edge into a
 * hub re-reads all of the hub's relationships (3,220 backlinks: 406k of the read's 429k buffers). Also fails when the
 * remote filter's EXISTS is pulled up into the join tree, where its index choice is made against the whole
 * statement's cost.
 * Seams: none; the shared fragments are composed as the link reads compose them and explained on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { relationshipFilterSql, temporalLinkJoinSql, type EdgeTemporalOpts } from '../src/core/link-validity.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode {
  'Node Type': string;
  'Parent Relationship'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

/** Every read of link_relationships in a plan: the index it uses, and whether it runs inside a per-row subquery. */
interface Probe { index: string; subPlan: boolean }

const PAGES = 6000;
const EDGES_PER_PAGE = 4;
const HUB_EDGES = 600;
const ENDED = 150;
const HUB = 'companies/hub-example';

for (const backend of testBackends()) describe(`link_relationships probe on a hub target (${backend})`, () => {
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
      `INSERT INTO pages (slug, type, title) SELECT 'people/probe-' || g, 'person', 'Probe ' || g FROM generate_series(1, $1::int) g`, [PAGES]);
    await engine.executeRaw(`INSERT INTO pages (slug, type, title) VALUES ($1, 'company', 'Hub Example')`, [HUB]);
    // Spread edges of four types, so an average (target, type) has one relationship, then the hub's inbound edges.
    await engine.executeRaw(
      `WITH p AS (SELECT id, row_number() OVER (ORDER BY id) AS n FROM pages WHERE slug LIKE 'people/probe-%')
       INSERT INTO links (from_page_id, to_page_id, link_type)
       SELECT a.id, b.id, (ARRAY['works_at', 'advises', 'invested_in', 'attended'])[k] FROM p a CROSS JOIN generate_series(1, $2::int) k JOIN p b ON b.n = (a.n + k * 977) % $1::int + 1`,
      [PAGES, EDGES_PER_PAGE]);
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type)
       SELECT p.id, h.id, 'works_at' FROM pages h,
         (SELECT id FROM pages WHERE slug LIKE 'people/probe-%' ORDER BY id LIMIT $2::int) p
       WHERE h.slug = $1`, [HUB, HUB_EDGES]);
    // One state row per edge and scope; the first ENDED edges into the hub ended in 2020, the rest are current.
    await engine.executeRaw(
      `WITH e AS (SELECT l.from_page_id, l.to_page_id, l.link_type,
                         t.slug = $1 AND row_number() OVER (PARTITION BY l.to_page_id ORDER BY l.from_page_id) <= $2::int AS ended
                    FROM links l JOIN pages t ON t.id = l.to_page_id)
       INSERT INTO link_relationships (from_page_id, to_page_id, link_type, scope, source_id, semantics, valid_ranges, status_now, evidence_hash)
       SELECT e.from_page_id, e.to_page_id, e.link_type, s.scope, 'default', 'state',
              CASE WHEN e.ended THEN datemultirange(daterange('2018-01-01', '2020-01-01')) ELSE datemultirange(daterange('2018-01-01', NULL)) END,
              CASE WHEN e.ended THEN 'ended' ELSE 'live' END, 'synthetic'
         FROM e CROSS JOIN (VALUES ('all'), ('world')) AS s(scope)`, [HUB, ENDED]);
    await engine.executeRaw('ANALYZE pages, links, link_relationships');
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  const inbound = (filter: string, join = '') =>
    `SELECT count(*)::int AS n${join ? ', count(lr_t.semantics)::int AS annotated' : ''}
       FROM links l JOIN pages t ON t.id = l.to_page_id ${join}
      WHERE t.slug = $1 AND ${filter}`;

  async function probes(sql: string): Promise<Probe[]> {
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (FORMAT JSON) ${sql}`, [HUB]);
    const raw = row['QUERY PLAN'];
    const found: Probe[] = [];
    const walk = (node: PlanNode, subPlan: boolean) => {
      const inside = subPlan || node['Parent Relationship'] === 'SubPlan';
      if (node['Index Name']?.startsWith('link_relationships')) found.push({ index: node['Index Name'], subPlan: inside });
      else if (node['Relation Name'] === 'link_relationships' && node['Node Type'] === 'Seq Scan') found.push({ index: 'seq scan', subPlan: inside });
      for (const child of node.Plans ?? []) walk(child, inside);
    };
    walk(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan, false);
    return found;
  }

  const filters: Array<[string, EdgeTemporalOpts, number]> = [
    ['live', {}, HUB_EDGES - ENDED],
    ['as of a day', { asOf: '2019-06-01' }, HUB_EDGES],
    ['ended', { status: 'ended' }, ENDED],
    ['during a window', { during: { from: '2023-01-01', until: '2024-01-01' } }, HUB_EDGES - ENDED],
  ];
  for (const excludePrivate of [false, true]) for (const [name, opts, expected] of filters) {
    test(`${excludePrivate ? 'remote' : 'local'} ${name} filter probes the primary key`, async () => {
      const sql = inbound(relationshipFilterSql('l', { ...opts, excludePrivate }));
      expect((await engine.executeRaw<{ n: number }>(sql, [HUB]))[0]!.n).toBe(expected);
      const found = await probes(sql);
      expect(found.map(p => p.index)).toEqual(['link_relationships_pkey']);
      if (excludePrivate) expect(found[0]!.subPlan).toBe(true);
    }, 120_000);
  }

  for (const excludePrivate of [false, true]) {
    test(`${excludePrivate ? 'world' : 'all'}-scope annotation join probes the primary key`, async () => {
      const sql = inbound('TRUE', temporalLinkJoinSql('l', excludePrivate));
      expect((await engine.executeRaw<{ n: number; annotated: number }>(sql, [HUB]))[0]).toEqual({ n: HUB_EDGES, annotated: HUB_EDGES });
      expect((await probes(sql)).map(p => p.index)).toEqual(['link_relationships_pkey']);
    }, 120_000);
  }
});
