/**
 * The bookkeeping prune of learned retrieval weights removes exactly the weights whose page or edge is gone, and finds
 * them by reading the links a fixed number of times, however many edge weights there are.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: `pruneRetrievalFeedback` deletes a `page` weight iff no page has its key as slug in its source, and a
 *     `link` weight iff no link from a page of its source renders as its `from|type|to` key; every other weight stays,
 *     and the returned count is the number deleted. It does so without joining the links once per weight.
 *  2. Regression: both kinds were one DELETE joined by OR, so neither NOT EXISTS could be an anti-join: once the edge
 *     hash did not fit in work_mem, Postgres joined every link again for each edge weight. With 204,000 links and 5,000
 *     weights of removed links the statement hit the 5-minute statement_timeout on every run and removed nothing. The
 *     work-bound test fails on master.
 *  3. Existing coverage: feedback-store and e2e/feedback-parity prune with a handful of weights and check counts. None
 *     crosses sources or kinds, keeps an edge to a soft-deleted page, or looks at how the rows are found.
 *  4. Seam: none. The statement is taken from the function through a wrapper over the transaction's `executeRaw`, which
 *     runs it under EXPLAIN ANALYZE with a small work_mem; the expected survivors are computed in the test from the
 *     pages and links tables.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { pruneRetrievalFeedback } from '../src/core/feedback/store.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

type Weight = { source_id: string; element_kind: 'page' | 'link'; element_key: string };
const w = (source_id: string, element_kind: Weight['element_kind'], element_key: string): Weight => ({ source_id, element_kind, element_key });
const OTHER = 'weights-prune-other';

const LIVE = [
  w('default', 'page', 'notes/wp-a'),
  w('default', 'page', 'notes/wp-soft-deleted'),
  w(OTHER, 'page', 'notes/wp-only-other'),
  w('default', 'link', 'notes/wp-a|mentions|notes/wp-b'),
  w('default', 'link', 'notes/wp-a|works_at|notes/wp-c'),
  w('default', 'link', 'notes/wp-c|mentions|notes/wp-soft-deleted'),
  w('default', 'link', 'notes/wp-a|cites|notes/wp-only-other'),
  w(OTHER, 'link', 'notes/wp-a|mentions|notes/wp-only-other'),
];
const PAGE_ORPHANS = [
  w('default', 'page', 'notes/wp-gone'),
  w('default', 'page', 'notes/wp-only-other'),
  w(OTHER, 'page', 'notes/wp-b'),
  w('default', 'page', 'notes/wp-a|mentions|notes/wp-b'),
];
const LINK_ORPHANS = [
  w('default', 'link', 'notes/wp-gone|mentions|notes/wp-b'),
  w('default', 'link', 'notes/wp-a|mentions|notes/wp-gone'),
  w('default', 'link', 'notes/wp-gone|mentions|notes/wp-gone-too'),
  w('default', 'link', 'notes/wp-b|mentions|notes/wp-a'),
  w('default', 'link', 'notes/wp-a|knows|notes/wp-b'),
  w(OTHER, 'link', 'notes/wp-a|mentions|notes/wp-b'),
  w('default', 'link', 'notes/wp-a'),
];

interface PlanNode {
  'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; 'Rows Removed by Join Filter'?: number; Plans?: PlanNode[];
}

/** Rows the plan handled: what each node returned or filtered out, times its loops. */
function rowsHandled(node: PlanNode): number {
  const own = ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Join Filter'] ?? 0)) * (node['Actual Loops'] ?? 0);
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsHandled(child), 0);
}

for (const backend of testBackends()) describe(`retrieval weight prune (${backend})`, () => {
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
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [OTHER]);
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM retrieval_weights');
    await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'notes/wp-%'`);
  });

  const addPage = async (source: string, slug: string, deleted = false) => {
    const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, deleted_at)
      VALUES ($1, $2, 'note', $1, 'Synthetic body', '{}'::jsonb, CASE WHEN $3::boolean THEN now() END) RETURNING id`, [slug, source, deleted]);
    return Number(row!.id);
  };
  const addLink = (from: number, to: number, type: string) =>
    engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type) VALUES ($1, $2, $3)`, [from, to, type]);
  const addWeights = (weights: Weight[]) => engine.executeRaw(`INSERT INTO retrieval_weights (source_id, element_kind, element_key, weight)
    SELECT * FROM unnest($1::text[], $2::text[], $3::text[], array_fill(0.3::real, ARRAY[cardinality($1::text[])]))`,
  [weights.map(x => x.source_id), weights.map(x => x.element_kind), weights.map(x => x.element_key)]);
  const id = (x: Weight) => `${x.source_id} ${x.element_kind} ${x.element_key}`;
  const stored = async () => (await engine.executeRaw<Weight>('SELECT source_id, element_kind, element_key FROM retrieval_weights')).map(id).sort();

  /** What should survive, computed from the pages and links tables without the statement under test. */
  const survivors = async (weights: Weight[]) => {
    const pages = await engine.executeRaw<{ id: number; source_id: string; slug: string }>('SELECT id, source_id, slug FROM pages');
    const byId = new Map(pages.map(p => [Number(p.id), p]));
    const exists = new Set(pages.map(p => id(w(p.source_id, 'page', p.slug))));
    for (const l of await engine.executeRaw<{ from_page_id: number; to_page_id: number; link_type: string }>('SELECT from_page_id, to_page_id, link_type FROM links')) {
      const from = byId.get(Number(l.from_page_id)), to = byId.get(Number(l.to_page_id));
      if (from && to) exists.add(id(w(from.source_id, 'link', `${from.slug}|${l.link_type}|${to.slug}`)));
    }
    return weights.map(id).filter(key => exists.has(key)).sort();
  };

  for (const [name, orphans] of [['page weights', PAGE_ORPHANS], ['edge weights', LINK_ORPHANS], ['both kinds', [...PAGE_ORPHANS, ...LINK_ORPHANS]]] as const) {
    test(`removes the orphaned ${name} and keeps every live weight`, async () => {
      const a = await addPage('default', 'notes/wp-a'), b = await addPage('default', 'notes/wp-b'), c = await addPage('default', 'notes/wp-c');
      const soft = await addPage('default', 'notes/wp-soft-deleted', true);
      const otherA = await addPage(OTHER, 'notes/wp-a'), only = await addPage(OTHER, 'notes/wp-only-other');
      await addLink(a, b, 'mentions');
      await addLink(a, c, 'works_at');
      await addLink(c, soft, 'mentions');
      await addLink(a, only, 'cites');
      await addLink(otherA, only, 'mentions');
      const weights = [...LIVE, ...orphans];
      await addWeights(weights);
      const expected = await survivors(weights);
      expect(expected).toEqual(LIVE.map(id).sort());

      expect(await pruneRetrievalFeedback(engine, 30)).toEqual({ events: 0, weights: orphans.length });
      expect(await stored()).toEqual(expected);
      expect(await pruneRetrievalFeedback(engine, 30)).toEqual({ events: 0, weights: 0 });
    }, 60_000);
  }

  test('edge weights are checked without joining the links once per weight', async () => {
    const LINKS = 6000, ORPHANS = 300;
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter)
      SELECT 'notes/wp-n' || i, 'default', 'note', 'Synthetic ' || i, 'Synthetic body', '{}'::jsonb FROM generate_series(1, 160) i`);
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type)
      SELECT f.id, t.id, 'mentions' FROM pages f CROSS JOIN pages t
      WHERE f.slug LIKE 'notes/wp-n%' AND t.slug LIKE 'notes/wp-n%' AND f.id <> t.id ORDER BY f.id, t.id LIMIT ${LINKS}`);
    await engine.executeRaw(`INSERT INTO retrieval_weights (source_id, element_kind, element_key, weight)
      SELECT 'default', 'link', 'notes/wp-removed-' || i || '|mentions|notes/wp-removed', 0.3 FROM generate_series(1, ${ORPHANS}) i`);
    for (const table of ['pages', 'links', 'retrieval_weights']) await engine.executeRaw(`ANALYZE ${table}`);

    const handled: number[] = [];
    await engine.transaction(async tx => {
      // An edge hash of this many links does not fit, as 200,000 do not fit in the default 4MB.
      await tx.executeRaw(`SET LOCAL work_mem = '64kB'`);
      await tx.executeRaw('SET LOCAL hash_mem_multiplier = 1');
      const spy = Object.create(tx) as BrainEngine;
      spy.executeRaw = (async (text: string, params?: unknown[]) => {
        if (!text.includes('DELETE FROM retrieval_weights')) return tx.executeRaw(text, params);
        const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
        const raw = row!['QUERY PLAN'];
        const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
        handled.push(rowsHandled(plan[0]!.Plan));
        return [];
      }) as BrainEngine['executeRaw'];
      await pruneRetrievalFeedback(spy, 30);
    });

    expect(await stored()).toEqual([]);
    expect(handled).toHaveLength(1);
    expect(handled[0], `rows handled to prune ${ORPHANS} edge weights against ${LINKS} links`).toBeLessThanOrEqual(25 * LINKS);
  }, 180_000);
});
