import { expect, test } from 'bun:test';
import { parseLinkListing, reportLinkPage } from '../src/core/ops/link-paging.ts';

test('the continuation rejects trailing bytes that the decoder would ignore', () => {
  const ctx = { remote: true } as Parameters<typeof parseLinkListing>[0];
  const params = { slug: 'ochre-card', limit: 1 };
  const page = parseLinkListing(ctx, 'get_links', params, {});
  const cursor = reportLinkPage(ctx, 'get_links', params, page, { returned: 1, nextId: 9 });
  const resume = (value: string) => parseLinkListing(ctx, 'get_links', { ...params, cursor: value }, {});
  expect(resume(cursor!).afterId).toBe(9);
  let code: string | undefined;
  try { resume(cursor + '.'); } catch (error) { code = (error as { canonical?: string }).canonical; }
  expect(code).toBe('link_cursor_invalid');
});
