/**
 * The dream cycle counts islanded pages on every cycle. Whether a link counts depends on its two pages and its origin
 * page being live and visible, and the query used to look those up per link endpoint: several reads of `pages` per scan,
 * growing with the links. It reads `pages` once for the links and once for the candidates, and scans `links`.
 *
 * Both are read from EXPLAIN (ANALYZE), which does not depend on timing: the rows the scans of `pages` visit, and how
 * many times a scan of `links` is started. A plan that probes `links` once per page starts hundreds.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { findOrphanPages } from '../src/core/engine-sql/links.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SOURCE = 'orphan-pages-read-once';
const OTHER = 'orphan-pages-read-once-other';
const LINKED = 390;

type PlanNode = { 'Relation Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[] };

function measure(node: PlanNode, into = { pageRows: 0, linkScans: 0 }): { pageRows: number; linkScans: number } {
  const loops = node['Actual Loops'] ?? 1;
  if (node['Relation Name'] === 'pages') into.pageRows += ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * loops;
  if (node['Relation Name'] === 'links') into.linkScans += loops;
  for (const child of node.Plans ?? []) measure(child, into);
  return into;
}

for (const backend of testBackends()) {
  describe(`islanded orphan scan (${backend})`, () => {
    let engine: BrainEngine;

    async function clear(): Promise<void> {
      const sources = [[SOURCE, OTHER]];
      await engine.executeRaw(
        `DELETE FROM needs_rederive WHERE derived_table = 'pages' AND derived_id IN (SELECT id::text FROM pages WHERE source_id = ANY($1::text[]))`, sources);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = ANY($1::text[])', sources);
      await engine.executeRaw('DELETE FROM sources WHERE id = ANY($1::text[])', sources);
    }

    const addPage = (slug: string, sourceId = SOURCE) => engine.executeRaw(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline) VALUES ($1, $2, 'note', $2, 'Example.', '')`, [sourceId, slug]);
    const link = (from: string, to: string, origin: string | null = null, toSource = SOURCE) => engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, origin_page_id)
       SELECT f.id, t.id, 'mentions', (SELECT id FROM pages WHERE source_id = $1 AND slug = $3)
         FROM pages f, pages t WHERE f.source_id = $1 AND f.slug = $2 AND t.source_id = $5 AND t.slug = $4`, [SOURCE, from, origin, to, toSource]);
    const linkRing = (firstStep: number, lastStep: number) => engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type)
       SELECT f.id, t.id, 'mentions'
         FROM generate_series(1, $2::int) n CROSS JOIN generate_series($3::int, $4::int) step
         JOIN pages f ON f.source_id = $1 AND f.slug = 'notes/linked-' || n
         JOIN pages t ON t.source_id = $1 AND t.slug = 'notes/linked-' || ((n + step - 1) % $2::int + 1)`, [SOURCE, LINKED, firstStep, lastStep]);

    beforeAll(async () => {
      if (backend === 'postgres') {
        const postgres = new PostgresEngine();
        await postgres.connect({ database_url: requirePostgresTestDatabase(), poolSize: 3 });
        engine = postgres;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        engine = pglite;
      }
      await engine.initSchema();
      await clear();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [SOURCE, OTHER]);
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline)
         SELECT $1, 'notes/linked-' || n, 'note', 'Linked ' || n, 'Example.', '' FROM generate_series(1, $2::int) n`, [SOURCE, LINKED]);
      await linkRing(1, 10);
      for (const slug of ['alone', 'from-deleted', 'deleted', 'to-deleted', 'hidden-origin-from', 'hidden-origin-to', 'hidden',
        'to-hidden', 'from-hidden', 'self', 'to-other-source', 'visible-origin-from', 'visible-origin-to']) await addPage(`cases/${slug}`);
      await addPage('cases/elsewhere', OTHER);
      await link('cases/deleted', 'cases/from-deleted');
      await link('cases/to-deleted', 'cases/deleted');
      await link('cases/hidden-origin-from', 'cases/hidden-origin-to', 'cases/hidden');
      await link('cases/to-hidden', 'cases/hidden');
      await link('cases/hidden', 'cases/from-hidden');
      await link('cases/self', 'cases/self');
      await link('cases/to-other-source', 'cases/elsewhere', null, OTHER);
      await link('cases/visible-origin-from', 'cases/visible-origin-to', 'notes/linked-1');
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'cases/deleted'`, [SOURCE]);
      await engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, reason) SELECT 'pages', id::text, 'test' FROM pages WHERE source_id = $1 AND slug = 'cases/hidden'`, [SOURCE]);
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE links');
    }, 180_000);

    afterAll(async () => {
      await clear();
      await engine.disconnect();
    });

    /** Rows the scans of `pages` visit, and scans of `links` started, while the cycle's orphan query runs. */
    async function reads() {
      let measured = { pageRows: -1, linkScans: -1 };
      await findOrphanPages({ run: async (fragment: Parameters<typeof renderFragment>[0]) => {
        const { text, params } = renderFragment(fragment);
        const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
        const raw = row!['QUERY PLAN'];
        measured = measure(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan);
        return { rows: [] };
      } } as unknown as Parameters<typeof findOrphanPages>[0], { sourceId: SOURCE });
      return measured;
    }

    const pageCount = async () => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages'))[0]!.n;

    test('a link counts only between live, visible pages and from a visible origin', async () => {
      expect((await engine.findOrphanPages({ sourceId: SOURCE })).map(row => row.slug)).toEqual([
        'cases/alone', 'cases/from-deleted', 'cases/from-hidden', 'cases/hidden-origin-from', 'cases/hidden-origin-to',
        'cases/to-deleted', 'cases/to-hidden',
      ]);
    });

    test('pages is read twice and links is scanned, however many links there are', async () => {
      const pages = await pageCount();
      const few = await reads();
      expect(few.pageRows).toBeGreaterThanOrEqual(pages);
      expect(few.pageRows).toBeLessThanOrEqual(2 * pages + 50);
      expect(few.linkScans).toBeLessThan(pages / 4);
      await linkRing(11, 30);
      await engine.executeRaw('ANALYZE links');
      const many = await reads();
      expect(many.pageRows).toBeLessThanOrEqual(2 * pages + 50);
      expect(many.linkScans).toBeLessThan(pages / 4);
    }, 120_000);
  });
}
