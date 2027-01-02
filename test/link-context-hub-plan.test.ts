import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readLinkContextMatches } from '../src/core/engine-sql/link-reads.ts';
import type { LegacyUnscopedRead } from '../src/core/engine-sql/brands.ts';

const spokes = 512;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO pages (slug, type, title)
    SELECT 'notes/page-' || g, 'note', 'Page ' || g FROM generate_series(0, $1::int) g`, [spokes]);
  // One hub linked in both directions. Most pages have just one neighbor.
  await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context)
    SELECT f.id, t.id, 'related_to', t.slug FROM pages f CROSS JOIN pages t
    WHERE f.id <> t.id AND (f.slug = 'notes/page-0' OR t.slug = 'notes/page-0')`);
  await engine.executeRaw('ANALYZE pages, links');
}, 120_000);

afterAll(async () => { await engine.disconnect(); });

type Plan = {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: Plan[];
};

function linkRowsRead(node: Plan): number {
  const own = node['Relation Name'] === 'links'
    ? (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'] : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + linkRowsRead(child), 0);
}

test.each(['outbound', 'inbound'])('matching %s contexts avoids a scan of the hub per edge', async direction => {
  const asks = Array.from({ length: 128 }, (_, i) => {
    const hub = 'notes/page-0';
    const spoke = `notes/page-${i + 1}`;
    const fromSlug = direction === 'outbound' ? hub : spoke;
    const toSlug = direction === 'outbound' ? spoke : hub;
    return { i, fromSourceId: 'default', fromSlug, toSourceId: 'default', toSlug, linkType: 'related_to', context: toSlug };
  });
  const visits: number[] = [];
  const exec = { executeRaw: async (sql: string, params: unknown[]) => {
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Plan }> }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    visits.push(linkRowsRead(row['QUERY PLAN'][0].Plan));
    return engine.executeRaw(sql, params);
  } };
  const matches = await readLinkContextMatches(exec as unknown as LegacyUnscopedRead, asks);
  expect(matches.sort((a, b) => a.i - b.i).map(m => [m.i, m.context]))
    .toEqual(asks.map(a => [a.i, a.context]));
  // A single pass over the fixture's links or a probe per edge is linear.
  expect(visits).toHaveLength(1);
  expect(visits[0]).toBeLessThanOrEqual(2 * spokes);
});
