/**
 * The entity a query names is found through the title index.
 *
 * Protects: `namedEntity` (run by every `query` call for its facts arm) probes `idx_pages_title_lower_hash` with the
 * query's substrings, and names the same entity as before.
 * Fails when: the lookup is `strpos($1, lower(title)) > 0`, which no index serves, so every query scans every page.
 * Seams: none; the statement namedEntity sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { namedEntity } from '../../src/core/search/entity-anchor.ts';
import { testBackends } from '../helpers/test-backends.ts';

interface PlanNode {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

function rowsRead(node: PlanNode): number {
  const own = node['Relation Name'] === 'pages'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1)
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0);
}

for (const backend of testBackends()) describe(`namedEntity on a large brain (${backend})`, () => {
  let engine: BrainEngine;
  const statements: Array<{ text: string; params: unknown[] }> = [];

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('../e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version)
      SELECT v.slug, 'default', v.type, v.title, 'body', '{}'::jsonb,
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM (SELECT 'notes/filler-' || i AS slug, 'note' AS type, 'Synthetic filler number ' || i AS title FROM generate_series(1, 12000) i
            UNION ALL VALUES ('companies/acme-example-labs', 'company', 'Acme Example Labs'),
                             ('companies/acme-example', 'company', 'Acme Example'),
                             ('people/alice-example', 'person', 'Alice Example'),
                             ('people/zoe-example', 'person', 'Zoë Ejemplo')) v`);
    await engine.executeRaw('ANALYZE pages');
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('../e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  async function named(query: string): Promise<string | null> {
    const recording = new Proxy(engine, {
      get(target, property) {
        if (property === 'executeRaw') return (text: string, params?: unknown[]) => {
          if (text.includes('matched_ids')) statements.push({ text, params: params ?? [] });
          return target.executeRaw(text, params);
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return (await namedEntity(recording, query, { sourceId: 'default' }))?.slug ?? null;
  }

  test('a question naming one company reads a handful of pages, not the brain', async () => {
    statements.length = 0;
    expect(await named('what does Acme Example Labs do')).toBe('companies/acme-example-labs');
    expect(statements).toHaveLength(1);
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statements[0]!.text}`, statements[0]!.params);
    const raw = row!['QUERY PLAN'];
    expect(rowsRead(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan)).toBeLessThan(500);
  }, 120_000);

  test.each<[string, string | null]>([
    ['Alice Example', 'people/alice-example'],
    ['latest news on ALICE EXAMPLE?', 'people/alice-example'],
    ['cuándo llamó Zoë Ejemplo', 'people/zoe-example'],
    ['acme example', 'companies/acme-example'],
    ['Alice Example and Acme Example Labs', null],
    ['malice examples', null],
    ['nothing anybody wrote down', null],
    ['ab', null],
  ])('%p names %p', async (query, expected) => {
    expect(await named(query)).toBe(expected);
  }, 60_000);

  test('a query too long to probe still finds its entity', async () => {
    expect(await named(`${'please look through everything we have written over the last few quarters and tell me '.repeat(2)}what Alice Example said`)).toBe('people/alice-example');
  }, 60_000);
});
