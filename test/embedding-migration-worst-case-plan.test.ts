/**
 * `gbrain migrate embeddings` prices a migration by paging through every stale chunk, 2,000 rows at a time, on a
 * `(page_id, chunk_index)` keyset. Written as an OR, the keyset is a filter and no index condition: each batch reads
 * the chunks before its cursor (or scans and sorts the whole table), so pricing a brain is quadratic in chunks. This
 * captures the statement the pricing pass sends and counts the chunk rows one late batch reads.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { planMigrationWorstCase } from '../src/core/embedding-migration-worst-case.ts';

const PAGES = 4000;
const CHUNKS_PER_PAGE = 3;
const CURSOR_PAGE = 3400;
const SCAN_PAGE = 2000;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter)
     SELECT 'default', 'notes/n-' || g, 'note', 'Note ' || g, 'Harbor ledger.', '', '{}'::jsonb
       FROM generate_series(1, $1::int) g`, [PAGES]);
  await engine.executeRaw('UPDATE pages SET knowledge_revision = COALESCE(knowledge_revision, gen_random_uuid())');
  await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision');
  await engine.executeRaw(
    `INSERT INTO content_chunks (page_id, chunk_index, chunk_text)
     SELECT p.id, i, 'Harbor ledger.' FROM pages p, generate_series(0, $1::int - 1) i ORDER BY p.id, i`, [CHUNKS_PER_PAGE]);
  await engine.executeRaw('ANALYZE');
}, 120_000);

afterAll(async () => { await engine.disconnect(); });

interface PlanNode { 'Node Type': string; Alias?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[] }
const find = (node: PlanNode, alias: string): PlanNode | undefined =>
  node.Alias === alias ? node : (node.Plans ?? []).map(n => find(n, alias)).find(Boolean);

describe('migration pricing stale-chunk scan plan', () => {
  test('a late batch starts at its cursor instead of reading the chunks before it', async () => {
    let sent: [string, unknown[]] | undefined;
    const real = engine.executeRaw.bind(engine);
    const spy = spyOn(engine, 'executeRaw').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (/FROM content_chunks cc/.test(sql) && /AS stale/.test(sql)) { sent ??= [sql, params!]; return []; }
      return real(sql, params);
    }) as typeof engine.executeRaw);
    try {
      await planMigrationWorstCase(engine, { to_model: 'openai:text-embedding-3-small', to_dims: 1024, dim_change: true } as never);
    } finally { spy.mockRestore(); }
    expect(sent).toBeDefined();
    const [text, params] = sent!;
    const late = [...params];
    late[2] = CURSOR_PAGE; late[3] = 0;
    const plan = await engine.transaction(async tx => {
      for (const off of ['seqscan', 'hashjoin', 'mergejoin', 'bitmapscan', 'sort', 'material']) await tx.executeRaw(`SET LOCAL enable_${off} = off`);
      const [row] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, late);
      return row!['QUERY PLAN'][0]!.Plan;
    });
    const chunks = find(plan, 'cc');
    expect(chunks).toBeDefined();
    const read = (chunks!['Actual Rows']! + (chunks!['Rows Removed by Filter'] ?? 0)) * chunks!['Actual Loops']!;
    expect(read).toBeLessThanOrEqual(SCAN_PAGE);
  }, 120_000);
});
