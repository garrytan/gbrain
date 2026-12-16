/**
 * `embed --stale` pages through stale chunks on `(cc.page_id, cc.chunk_index) > (cursor) ORDER BY page_id, chunk_index`,
 * joined to `pages`. Postgres does not carry the row comparison over to `pages`, so without a bound on `p.id` a merge
 * join reads the pages primary key from its first row up to the cursor on every batch, and listing a whole brain is
 * quadratic in pages. This takes the exact statement and counts the page rows one late batch reads under the merge
 * join the planner picks on a large brain.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { listStaleChunks } from '../src/core/engine-sql/chunks.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';

const PAGES = 4000;
const CURSOR = 3500;
const BATCH = 200;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter)
     SELECT 'default', 'notes/n-' || g, 'note', 'Note ' || g, 'Harbor ledger.', '', '{}'::jsonb
       FROM generate_series(1, $1::int) g`, [PAGES]);
  await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text) SELECT id, 0, 'Harbor ledger.' FROM pages ORDER BY id`);
  await engine.executeRaw('ANALYZE');
}, 120_000);

afterAll(async () => { await engine.disconnect(); });

interface PlanNode { 'Node Type': string; 'Relation Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[] }
const find = (node: PlanNode, relation: string): PlanNode | undefined =>
  node['Relation Name'] === relation ? node : (node.Plans ?? []).map(n => find(n, relation)).find(Boolean);

describe('stale-chunk listing plan', () => {
  for (const sourceId of [undefined, 'default']) {
    test(`a late batch reads its own window of pages (${sourceId ? 'one source' : 'all sources'})`, async () => {
      let sent: { text: string; params: unknown[] } | undefined;
      const recorder = { run: async (fragment: Parameters<typeof renderFragment>[0]) => { sent = renderFragment(fragment); return { rows: [] }; } };
      await listStaleChunks(recorder as never, 'embedding', { batchSize: BATCH, afterPageId: CURSOR, afterChunkIndex: 0, sourceId });
      expect(sent).toBeDefined();
      const plan = await engine.transaction(async tx => {
        for (const off of ['seqscan', 'hashjoin', 'nestloop', 'bitmapscan', 'sort']) await tx.executeRaw(`SET LOCAL enable_${off} = off`);
        const [row] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sent!.text}`, sent!.params);
        return row!['QUERY PLAN'][0]!.Plan;
      });
      const pages = find(plan, 'pages');
      expect(pages).toBeDefined();
      expect((pages!['Actual Rows']! + (pages!['Rows Removed by Filter'] ?? 0)) * pages!['Actual Loops']!).toBeLessThanOrEqual(2 * BATCH);
    });
  }
});
