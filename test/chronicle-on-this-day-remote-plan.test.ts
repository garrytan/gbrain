/**
 * `chronicle_on_this_day` for a reader that hides private pages reaches the event page by primary key.
 *
 * Protects: the statement costs the matching timeline rows, not matching rows x pages, and still returns exactly the
 * visible rows with their event page fields.
 * Fails when: the pages joins are plain joins next to the privacy WHERE terms. Those terms put such a large estimate on
 * the outer rows that a sequential scan of pages per result row for the `ep` join is inside the planner's 1% cost tie
 * (20k pages, 97 matching rows: 500k of the read's 579k buffers).
 * Seams: none; the statement is captured from the shared engine-sql builder and explained on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { LegacyUnscopedRead } from '../src/core/engine-sql/brands.ts';
import { renderFragment, type SqlFragment } from '../src/core/engine-sql/fragment.ts';
import { getOnThisDay } from '../src/core/engine-sql/timeline.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  Alias?: string;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
}

const PAGES = 4000;
const MATCHING = 60;
const DATE = '2026-03-05';

for (const backend of testBackends()) describe(`chronicle_on_this_day with private pages hidden (${backend})`, () => {
  let engine: BrainEngine;

  async function eventPage(slug: string, opts: { sourceId?: string; visibility?: string; deleted?: boolean } = {}): Promise<number> {
    const [row] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, type, title, frontmatter, deleted_at)
       VALUES ($1, $2, 'note', $2, jsonb_build_object('event', jsonb_build_object('kind', 'call'), 'visibility', $3::text),
               CASE WHEN $4::boolean THEN now() END) RETURNING id`,
      [opts.sourceId ?? 'default', slug, opts.visibility ?? 'world', opts.deleted === true]);
    return Number(row.id);
  }

  async function entry(slug: string, summary: string, eventPageId: number | null = null): Promise<void> {
    await engine.executeRaw(
      `INSERT INTO timeline_entries (page_id, date, source, summary, event_page_id)
       SELECT id, '2024-03-05', 'notes', $2, $3::int FROM pages WHERE source_id = 'default' AND slug = $1`,
      [slug, summary, eventPageId]);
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
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('other-example', 'other-example') ON CONFLICT (id) DO NOTHING`);
    await engine.executeRaw(
      `INSERT INTO pages (slug, type, title, frontmatter)
       SELECT 'notes/day-' || g, 'note', 'Day ' || g, '{}'::jsonb FROM generate_series(1, $1::int) g`, [PAGES]);
    await engine.executeRaw(
      `INSERT INTO timeline_entries (page_id, date, source, summary)
       SELECT id, date '2024-06-01' + (id % 90), 'notes', 'another day ' || id FROM pages WHERE slug LIKE 'notes/day-%'`);
    for (let n = 1; n <= MATCHING; n++) await entry(`notes/day-${n * 37}`, `plain ${n}`);

    await entry('notes/day-5', 'visible event', await eventPage('life/events/visible'));
    await entry('notes/day-6', 'private event', await eventPage('life/events/private', { visibility: 'private' }));
    await entry('notes/day-7', 'deleted event', await eventPage('life/events/deleted', { deleted: true }));
    await entry('notes/day-8', 'event in another source', await eventPage('life/events/elsewhere', { sourceId: 'other-example' }));
    await entry('notes/day-9', 'private page');
    await engine.executeRaw(`UPDATE pages SET frontmatter = '{"visibility":"private"}'::jsonb WHERE slug = 'notes/day-9'`);
    await entry('notes/day-10', 'deleted page');
    await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/day-10'`);
    await engine.executeRaw('ANALYZE sources, pages, timeline_entries');
  }, 180_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('returns the visible rows with their event page fields', async () => {
    const rows = await engine.getOnThisDay({ date: DATE, limit: 500, sourceId: 'default', excludePrivate: true });
    const bySummary = new Map(rows.map(r => [r.summary, r]));
    expect([...bySummary.keys()].sort()).toEqual(
      [...Array.from({ length: MATCHING }, (_, i) => `plain ${i + 1}`), 'visible event', 'event in another source'].sort());
    expect(bySummary.get('visible event')).toMatchObject({ page_slug: 'notes/day-5', event_slug: 'life/events/visible', kind: 'call' });
    expect(bySummary.get('event in another source')).toMatchObject({ page_slug: 'notes/day-8', event_slug: null, kind: null });
  });

  const scopes: Array<[string, { sourceId?: string; sourceIds?: string[] }]> = [['one source', { sourceId: 'default' }], ['a source list', { sourceIds: ['default'] }], ['no source', {}]];
  for (const [name, scope] of scopes) {
    test(`${name}: no part of the plan scans pages once per result row`, async () => {
      let statement: SqlFragment | undefined;
      const recorder = { dialect: engine.kind, run: async (f: SqlFragment) => { statement = f; return { rows: [], affectedRows: 0 }; } };
      await getOnThisDay(recorder as unknown as LegacyUnscopedRead, { date: DATE, excludePrivate: true, ...scope });
      const { text, params } = renderFragment(statement!);
      const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
      const raw = row['QUERY PLAN'];
      const eventScans: Array<{ node: string; loops: number }> = [];
      const walk = (node: PlanNode) => {
        if (node['Relation Name'] === 'pages' && node.Alias === 'ep') eventScans.push({ node: node['Node Type'], loops: node['Actual Loops'] ?? 0 });
        for (const child of node.Plans ?? []) walk(child);
      };
      walk(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0].Plan);
      expect(eventScans.length).toBeGreaterThan(0);
      expect(eventScans.filter(scan => scan.node === 'Seq Scan')).toEqual([]);
    }, 120_000);
  }
});
