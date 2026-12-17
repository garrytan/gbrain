/**
 * The identity-sibling title lookup reads the pages that can match, not every person and company.
 *
 * Protects: both statements that look for pages titled `<name>` or `<prefix>: <name>` (the one `search` and `query`
 * run through readIdentitySiblings, and the engine member) are served by the title indexes and return the same pages.
 * Fails when: the suffix arm is only `lower(title) LIKE '%: <name>'`, which no index serves, so the OR reads every
 * page of every linkable type on each call.
 * Seams: none; the statement each caller sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { readIdentitySiblingCandidates } from '../../src/core/engine-sql/entity-reads.ts';
import { readIdentitySiblings } from '../../src/core/mentions/siblings.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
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

const TYPES = ['person', 'company'];

for (const backend of testBackends()) describe(`identity sibling title lookup on a large brain (${backend})`, () => {
  let engine: BrainEngine;
  let statements: Array<{ text: string; params: unknown[] }> = [];
  const record = (text: string, params?: unknown[]) => {
    if (text.includes('lower(title) LIKE')) statements.push({ text, params: params ?? [] });
    return engine.executeRaw(text, params);
  };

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
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter)
      SELECT v.slug, 'default', v.type, v.title, repeat('synthetic body ', 40), '{}'::jsonb
      FROM (SELECT CASE WHEN i % 2 = 0 THEN 'people/filler-' ELSE 'companies/filler-' END || i AS slug,
                   CASE WHEN i % 2 = 0 THEN 'person' ELSE 'company' END AS type,
                   'Synthetic ' || md5(i::text) AS title FROM generate_series(1, 12000) i
            UNION ALL VALUES ('people/alice-example', 'person', 'Alice Example'),
                             ('people/crm-alice-example', 'person', 'CRM: Alice Example'),
                             ('notes/alice-example', 'note', 'Alice Example'),
                             ('people/malice-example', 'person', 'Malice Example'),
                             ('companies/percent-example', 'company', 'Account: 100%_Example'),
                             ('companies/percent-decoy', 'company', 'Account: 100 percent Example')) v`);
    await engine.executeRaw('VACUUM ANALYZE pages');
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('../e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  async function expectIndexed() {
    expect(statements).toHaveLength(1);
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statements[0]!.text}`, statements[0]!.params);
    const raw = row!['QUERY PLAN'];
    expect(rowsRead(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan)).toBeLessThan(500);
  }

  const member = async (subject: string) => {
    statements = [];
    const exec = { executeRaw: record } as unknown as Parameters<typeof readIdentitySiblingCandidates>[0];
    return (await readIdentitySiblingCandidates(exec, 'default', { types: TYPES, subject, limit: 5 })).map(r => r.slug);
  };

  test('the engine member finds the exact title and the prefixed one through the indexes', async () => {
    expect(await member('alice example')).toEqual(['people/alice-example', 'people/crm-alice-example']);
    await expectIndexed();
  }, 120_000);

  test.each<[string, string[]]>([
    ['100%_example', ['companies/percent-example']],
    ['example', []],
    ['lice example', []],
    ['nobody by this name', []],
  ])('the engine member for %p returns %p', async (subject, expected) => {
    expect(await member(subject)).toEqual(expected);
  }, 60_000);

  test('the lookup search and query run is served by the same indexes', async () => {
    statements = [];
    const recording = new Proxy(engine, {
      get(target, property) {
        if (property === 'executeRaw') return record;
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await readIdentitySiblings(recording, 'default', { slug: 'people/alice-example', title: 'Alice Example' }, { excludePrivate: false });
    expect(statements[0]?.params[2]).toBe('alice example');
    const rows = await engine.executeRaw<{ slug: string }>(statements[0]!.text, statements[0]!.params);
    expect(rows.map(r => r.slug).sort()).toEqual(['people/alice-example', 'people/crm-alice-example']);
    await expectIndexed();
  }, 120_000);
});
