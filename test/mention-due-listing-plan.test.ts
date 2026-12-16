/**
 * The mention pass pages through a source in id order (`p.id > $3 ORDER BY p.id LIMIT 200`) with `page_mention_state`
 * left-joined for the due predicate. Postgres does not carry `p.id > $3` over to the joined table, so without the
 * bound in the join condition a merge join reads `page_mention_state` from its first row up to the cursor on every
 * batch, and a full pass is quadratic in pages. This captures the statement the pass sends and counts the state rows
 * one late batch reads under the merge join the planner picks on a large brain.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMentionPass } from '../src/core/mentions/pass.ts';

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
  await engine.executeRaw(`INSERT INTO page_mention_state (page_id, source_id) SELECT id, source_id FROM pages ORDER BY id`);
  await engine.executeRaw('ANALYZE');
}, 120_000);

afterAll(async () => { await engine.disconnect(); });

interface PlanNode { 'Node Type': string; 'Relation Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[] }
const find = (node: PlanNode, relation: string): PlanNode | undefined =>
  node['Relation Name'] === relation ? node : (node.Plans ?? []).map(n => find(n, relation)).find(Boolean);

describe('mention due-page listing plan', () => {
  test('a batch late in the pass reads its own window of page_mention_state, not every row before it', async () => {
    const spy = spyOn(engine, 'executeRaw');
    let sent: [string, unknown[]] | undefined;
    try {
      await runMentionPass(engine, { sourceId: 'default', maxPages: 1 });
      sent = spy.mock.calls.find(([sql]) => String(sql).includes('AS mention_ignore, p.body_storage')) as [string, unknown[]] | undefined;
    } finally { spy.mockRestore(); }
    expect(sent).toBeDefined();
    const [text, params] = sent!;
    const plan = await engine.transaction(async tx => {
      for (const off of ['seqscan', 'hashjoin', 'nestloop', 'bitmapscan', 'sort']) await tx.executeRaw(`SET LOCAL enable_${off} = off`);
      const [row] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, [params[0], params[1], CURSOR, BATCH]);
      return row!['QUERY PLAN'][0]!.Plan;
    });
    const state = find(plan, 'page_mention_state');
    expect(state).toBeDefined();
    const read = (state!['Actual Rows']! + (state!['Rows Removed by Filter'] ?? 0)) * state!['Actual Loops']!;
    expect(read).toBeLessThanOrEqual(2 * BATCH);
  });
});
