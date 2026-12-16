/**
 * `embed --stale --priority recent` lists stale chunks newest page first, 2,000 per batch. `pages.updated_at` is NOT
 * NULL and `idx_pages_updated_at_desc` exists for this listing, but an ORDER BY with NULLS LAST cannot use a plain DESC
 * index, and an OR keyset is no index condition: every batch then scanned and sorted all pages. This takes the exact
 * statement and checks that a late batch walks that index from its cursor.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { listStaleChunks } from '../src/core/engine-sql/chunks.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';

const PAGES = 4000;
const CURSOR = 3500;
const BATCH = 200;
let engine: PGLiteEngine;
let cursorAt = '';

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, updated_at)
     SELECT 'default', 'notes/n-' || g, 'note', 'Note ' || g, 'Harbor ledger.', '', '{}'::jsonb, timestamptz '2026-06-01 00:00:00+00' - make_interval(mins => g)
       FROM generate_series(1, $1::int) g`, [PAGES]);
  await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text) SELECT id, 0, 'Harbor ledger.' FROM pages ORDER BY id`);
  await engine.executeRaw('ANALYZE');
  const [row] = await engine.executeRaw<{ at: string }>(
    `SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM pages WHERE slug = 'notes/n-' || $1::int`, [CURSOR]);
  cursorAt = row!.at;
}, 120_000);

afterAll(async () => { await engine.disconnect(); });

interface PlanNode { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[] }
const find = (node: PlanNode, relation: string): PlanNode | undefined =>
  node['Relation Name'] === relation ? node : (node.Plans ?? []).map(n => find(n, relation)).find(Boolean);

describe('stale-chunk listing plan, most recent first', () => {
  for (const sourceId of [undefined, 'default']) {
    test(`a late batch walks idx_pages_updated_at_desc from its cursor (${sourceId ? 'one source' : 'all sources'})`, async () => {
      let sent: { text: string; params: unknown[] } | undefined;
      const recorder = { run: async (fragment: Parameters<typeof renderFragment>[0]) => { sent = renderFragment(fragment); return { rows: [] }; } };
      await listStaleChunks(recorder as never, 'embedding', { batchSize: BATCH, orderBy: 'updated_desc', afterPageId: CURSOR, afterChunkIndex: 0, afterUpdatedAt: cursorAt, sourceId });
      expect(sent).toBeDefined();
      const plan = await engine.transaction(async tx => {
        for (const off of ['seqscan', 'hashjoin', 'mergejoin', 'bitmapscan', 'sort']) await tx.executeRaw(`SET LOCAL enable_${off} = off`);
        const [row] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sent!.text}`, sent!.params);
        return row!['QUERY PLAN'][0]!.Plan;
      });
      const pages = find(plan, 'pages');
      expect(pages?.['Index Name']).toBe('idx_pages_updated_at_desc');
      expect((pages!['Actual Rows']! + (pages!['Rows Removed by Filter'] ?? 0)) * pages!['Actual Loops']!).toBeLessThanOrEqual(2 * BATCH);
    });
  }
});
