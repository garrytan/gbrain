/**
 * GST-6166 clean-room regressions for #11363 (empty link selectors) and
 * #11365 (altered link continuation cursor).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { parseLinkListing, reportLinkPage } from '../src/core/ops/link-paging.ts';

describe('#11363 empty link selectors fail closed instead of widening', () => {
  let engine: PGLiteEngine;
  const fromSlug = 'notes/amber-sample';
  const toSlug = 'notes/ochre-sample';

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    for (const slug of [fromSlug, toSlug]) {
      await engine.putPage(slug, { title: slug, type: 'note', compiled_truth: 'Sample pigment note.', timeline: '' });
    }
    await engine.addLink(fromSlug, toSlug, '', 'mentions', 'manual');
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  const makeCtx = (remote: boolean): OperationContext => ({
    engine,
    remote,
    sourceId: 'default',
    config: {},
    transport: remote ? 'mcp' : 'cli',
    logger: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
  }) as unknown as OperationContext;

  const expectInvalidParams = async (fn: () => Promise<unknown>) => {
    let code: string | undefined;
    try {
      await fn();
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe('invalid_params');
  };

  test('empty or whitespace link_type / link_source is refused on get_links, get_backlinks, remove_link, and traverse_graph', async () => {
    for (const remote of [false, true]) {
      const ctx = makeCtx(remote);
      const run = (op: string, params: Record<string, unknown>) => operationsByName[op]!.handler(ctx, params);

      const baseline = (await run('get_links', { slug: fromSlug, link_type: 'mentions' })) as unknown[];
      expect(baseline.length).toBe(1);

      for (const bad of ['', '   ']) {
        await expectInvalidParams(() => run('get_links', { slug: fromSlug, link_type: bad }));
        await expectInvalidParams(() => run('get_backlinks', { slug: toSlug, link_type: bad }));
        await expectInvalidParams(() => run('remove_link', { from: fromSlug, to: toSlug, link_source: bad }));
        await expectInvalidParams(() => run('traverse_graph', { slug: fromSlug, link_type: bad }));
      }
      // #13044: remove_link treats link_type: '' as untyped-only (never widening to typed edges),
      // while whitespace-only link_type still fails closed with invalid_params.
      await expectInvalidParams(() => run('remove_link', { from: fromSlug, to: toSlug, link_type: '   ' }));
      expect(await run('remove_link', { from: fromSlug, to: toSlug, link_type: '' })).toEqual({ status: 'ok', removed: 0 });

      // Typed edge must still exist untouched after all refused and untyped-only remove_link attempts.
      const after = (await run('get_links', { slug: fromSlug, link_type: 'mentions' })) as unknown[];
      expect(after.length).toBe(1);
    }
  });
});

describe('#11365 link listing continuation rejects altered cursor text', () => {
  test('original cursor resumes while trailing punctuation or padding raises link_cursor_invalid', () => {
    const ctx = { remote: true } as Parameters<typeof parseLinkListing>[0];
    const params = { slug: 'notes/ochre-card', limit: 1 };
    const listing = parseLinkListing(ctx, 'get_links', params, {});
    const cursor = reportLinkPage(ctx, 'get_links', params, listing, { returned: 1, nextId: 17 });
    expect(cursor).toBeDefined();

    const resumed = parseLinkListing(ctx, 'get_links', { ...params, cursor: cursor! }, {});
    expect(resumed.afterId).toBe(17);

    for (const altered of [cursor! + '.', cursor! + '=', cursor! + ' ', cursor! + '!']) {
      let canonical: string | undefined;
      try {
        parseLinkListing(ctx, 'get_links', { ...params, cursor: altered }, {});
      } catch (error) {
        canonical = (error as { canonical?: string }).canonical;
      }
      expect(canonical).toBe('link_cursor_invalid');
    }
  });
});
