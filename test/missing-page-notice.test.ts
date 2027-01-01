/**
 * An empty per-page list must not look the same for a page without rows and for a slug that names no page.
 *
 * 1. Protects: get_links, get_backlinks, traverse_graph, get_tags, get_timeline and get_chunks keep the bare `[]` and
 *    add one `empty_retrieval` info notice when no page the caller can read has the slug.
 * 2. Fails when: a missing page answers `[]` with no word, an existing page without rows gets the notice, or a private
 *    page is told apart from a missing one, also through its old slug; or the old slug of a renamed page is called unknown.
 * 3. No new seam: the real handlers over PGLite.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import type { Notice } from '../src/core/agent-output.ts';
import { recordRenameAlias } from '../src/core/page-state/rename-alias.ts';

const READS = ['get_links', 'get_backlinks', 'traverse_graph', 'get_tags', 'get_timeline', 'get_chunks'];
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: '' });
  await engine.putPage('people/hidden-example', { type: 'person', title: 'Hidden Example', compiled_truth: '', frontmatter: { visibility: 'private' } });
  await recordRenameAlias(engine, 'default', 'people/alice-old', 'people/alice-example');
  await recordRenameAlias(engine, 'default', 'people/hidden-old', 'people/hidden-example');
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

async function read(tool: string, params: Record<string, unknown>): Promise<{ rows: unknown; notices: Notice[] }> {
  const notices: Notice[] = [];
  const ctx = {
    engine, config: { engine: 'pglite' }, sourceId: 'default', remote: true, dryRun: false,
    logger: { info() {}, warn() {}, error() {} }, emitNotice: (n: Notice) => { notices.push(n); },
  } as unknown as OperationContext;
  return { rows: await operationsByName[tool]!.handler(ctx, params), notices };
}

for (const more of [{ group: 'page' }, { type: 'person' }]) {
  test(`get_backlinks ${JSON.stringify(more)} says it too`, async () => {
    const codes = async (slug: string) => (await read('get_backlinks', { slug, ...more })).notices.map(n => n.code);
    expect(await codes('people/alcie-example')).toContain('empty_retrieval');
    expect(await codes('people/alice-example')).not.toContain('empty_retrieval');
  });
}

for (const tool of READS) {
  test(`${tool}: a slug that names no page is said, a page without rows is not`, async () => {
    const missing = await read(tool, { slug: 'people/alcie-example' });
    expect(missing.rows).toEqual([]);
    expect(missing.notices.map(n => [n.code, n.kind])).toEqual([['empty_retrieval', 'info']]);
    expect(missing.notices[0]!.why).toContain('people/alcie-example');
    expect(missing.notices[0]!.fix?.mcp).toEqual({ tool: 'resolve_slugs', arguments: { partial: 'people/alcie-example' } });
    expect(await read(tool, { slug: 'people/alice-example' })).toEqual({ rows: [], notices: [] });
  });

  test(`${tool}: a private page reads like a missing one`, async () => {
    const told = async (slug: string) => JSON.stringify(await read(tool, { slug })).replaceAll(slug, '<slug>');
    expect(await told('people/hidden-example')).toBe(await told('people/nobody-example'));
    expect(await told('people/hidden-old')).toBe(await told('people/nobody-example'));
  });

  test(`${tool}: the old slug of a renamed page names the current one`, async () => {
    const { rows, notices } = await read(tool, { slug: 'people/alice-old' });
    expect(rows).toEqual([]);
    expect(notices.map(n => [n.code, n.fix?.mcp])).toEqual([['empty_retrieval', { tool: 'get_page', arguments: { slug: 'people/alice-example' } }]]);
    expect(notices[0]!.why).toContain('"people/alice-old" is an old slug of the page "people/alice-example"');
  });
}
