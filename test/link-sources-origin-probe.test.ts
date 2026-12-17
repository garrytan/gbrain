/**
 * A remote `list_link_sources` looks up each link's origin page once.
 *
 * Protects: the source-scope, liveness and privacy tests of an edge's origin page share one primary-key lookup, and
 * the counts still leave out an edge whose origin is private, deleted or in another source.
 * Fails when: the origin's scope test and its privacy test are two EXISTS over the same page row, which probes `pages`
 * twice for every link with an origin (20k pages, 42k such links: 126k extra buffers per call).
 * Seams: none; the statement is recorded from the operation's own dispatch and explained on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode {
  'Relation Name'?: string;
  Alias?: string;
  Plans?: PlanNode[];
}

for (const backend of testBackends()) describe(`remote list_link_sources (${backend})`, () => {
  let engine: BrainEngine;

  async function page(slug: string, opts: { sourceId?: string; visibility?: string; deleted?: boolean } = {}): Promise<number> {
    const [row] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, type, title, frontmatter, deleted_at)
       VALUES ($1, $2, 'note', $2, jsonb_build_object('visibility', $3::text), CASE WHEN $4::boolean THEN now() END) RETURNING id`,
      [opts.sourceId ?? 'default', slug, opts.visibility ?? 'world', opts.deleted === true]);
    return Number(row!.id);
  }

  async function link(from: number, to: number, source: string, origin: number | null): Promise<void> {
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id) VALUES ($1, $2, 'related_to', $3, $4)`,
      [from, to, source, origin]);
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
    const a = await page('notes/a-example'), b = await page('notes/b-example'), c = await page('notes/c-example');
    await link(a, b, 'markdown', null);
    await link(b, c, 'markdown', null);
    await link(a, b, 'frontmatter', await page('notes/visible-origin-example'));
    await link(a, c, 'private-origin', await page('notes/private-origin-example', { visibility: 'private' }));
    await link(b, a, 'deleted-origin', await page('notes/deleted-origin-example', { deleted: true }));
    await link(c, a, 'other-origin', await page('notes/other-origin-example', { sourceId: 'other-example' }));
  }, 120_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('counts the edges whose origin the reader may see, with one lookup of the origin page', async () => {
    const original = engine.executeRaw;
    let statement: { sql: string; params: unknown[] } | undefined;
    engine.executeRaw = function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
      if (args[0].includes('SELECT l.link_source, COUNT(*)')) statement = { sql: args[0], params: (args[1] ?? []) as unknown[] };
      return original.apply(this, args);
    } as typeof engine.executeRaw;
    let text: string;
    try {
      const out = await dispatchToolCall(engine, 'list_link_sources', {}, { remote: true, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'] });
      text = out.content.map(c => c.text).join('\n');
      expect(out.isError, text).toBeFalsy();
    } finally {
      engine.executeRaw = original;
    }
    expect(JSON.parse(text)).toEqual([{ link_source: 'markdown', count: 2 }, { link_source: 'frontmatter', count: 1 }]);

    expect(statement).toBeDefined();
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (FORMAT JSON) ${statement!.sql}`, statement!.params);
    const raw = row!['QUERY PLAN'];
    const originScans: string[] = [];
    const walk = (node: PlanNode) => {
      if (node['Relation Name'] === 'pages' && (node.Alias === 'lo' || node.Alias === 'origin_private')) originScans.push(node.Alias);
      for (const child of node.Plans ?? []) walk(child);
    };
    walk(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan);
    expect(originScans).toEqual(['lo']);
  }, 120_000);
});
