/**
 * The stale-extraction listing (`listStalePagesForExtraction`: `... AND id > $n ORDER BY id LIMIT $m`) pages through
 * the brain one batch at a time, so each batch must walk the primary key and stop after `$m` rows. Its guest-source
 * exclusion used to be NOT EXISTS, which the planner turns into an anti join it expects to keep about one row; the
 * cheapest plan for one row is a sequential scan of every page plus a sort, run again for every batch. This reads the
 * plan of the exact statement the listing sends, after ANALYZE, on a brain with two sources and no guest source.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { listStalePagesForExtraction } from '../src/core/engine-sql/pages.ts';
import { LINK_EXTRACTOR_VERSION_TS } from '../src/core/link-extraction.ts';

const PAGES = 3000;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('archive-a', 'archive-a', NULL) ON CONFLICT DO NOTHING`);
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter)
     SELECT CASE WHEN g % 5 = 0 THEN 'default' ELSE 'archive-a' END, 'notes/n-' || g, 'note', 'Note ' || g,
            'Body of note ' || g || ' about the harbor ledger.', '', '{}'::jsonb
       FROM generate_series(1, $1::int) g`, [PAGES]);
  await engine.executeRaw('ANALYZE');
}, 120_000);

afterAll(async () => { await engine.disconnect(); });

interface PlanNode { 'Node Type': string; 'Parent Relationship'?: string; 'Relation Name'?: string; 'Index Name'?: string; Plans?: PlanNode[] }

describe('stale-extraction listing plan', () => {
  test('a batch walks the pages primary key instead of scanning and sorting every page', async () => {
    let sent: { text: string; params: unknown[] } | undefined;
    const recorder = { unsafe: async (text: string, params: unknown[]) => { sent = { text, params }; return { rows: [] }; } };
    await listStalePagesForExtraction(recorder as never, { batchSize: 25, afterPageId: 100, versionTs: LINK_EXTRACTOR_VERSION_TS });
    expect(sent).toBeDefined();
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (FORMAT JSON) ${sent!.text}`, sent!.params);
    const top = row!['QUERY PLAN'][0]!.Plan;
    // The batch's own rows come from the Limit's outer child; init plans and subplans (the wanted-links lookup) sit beside it.
    const outer = (top.Plans ?? []).find(n => (n['Parent Relationship'] ?? 'Outer') === 'Outer');
    expect(top['Node Type']).toBe('Limit');
    expect(outer?.['Node Type']).not.toBe('Sort');
    expect(outer?.['Relation Name']).toBe('pages');
    expect(outer?.['Index Name']).toBe('pages_pkey');
  });
});
