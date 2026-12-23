/** #13360 on a managed brain: a page edited through gbrain keeps the edit, and the rest of the source still arrives. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { loadActivePublishedWorksSource } from '../src/core/published-works/lock.ts';
import { parsePublishedWorksSourceConfig } from '../src/core/published-works/source-config.ts';
import { runPublishedWorksSync } from '../src/core/published-works/sync.ts';
import type { HttpFetchFn } from '../src/core/published-works/types.ts';
import { worksRefresh } from '../src/core/published-works/works-ops.ts';
import { createConnectorFixture, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const NOTE = '\n## Owner notes\n\nQuote the second answer in the memo.\n';
const SHOWS = { 'first-show': 'https://example.com', 'second-show': 'https://example.org' } as const;
type Show = keyof typeof SHOWS;

const { engines, env, boundSource, setup, teardown } = createConnectorFixture();
beforeAll(setup, 180_000);
afterAll(teardown);

async function twoShows(engine: BrainEngine) {
  const about: Record<string, string> = {};
  const episodes: Record<Show, string[]> = { 'first-show': ['one-1'], 'second-show': ['two-1'] };
  const { id } = await boundSource(engine, { kind: 'published-works', pw_record: 'git', federated: false,
    pw_feeds: Object.entries(SHOWS).map(([feed_id, base]) => ({ feed_id, kind: 'podcast', fetch_url: `${base}/feed.xml`, display_url: `${base}/feed.xml`, ownership: 'solo', role: 'host', subtype: 'podcast', added_at: '2026-01-01T00:00:00.000Z' })) });
  const http: HttpFetchFn = async ({ url }) => {
    const [show, base] = Object.entries(SHOWS).find(([, origin]) => url.startsWith(origin))! as [Show, string];
    const feed = url.endsWith('/feed.xml');
    const item = (guid: string) => `<item><guid>${guid}</guid><link>${base}/${guid}</link><title>${guid}</title><pubDate>Mon, 02 Mar 2026 12:00:00 GMT</pubDate><description>${about[guid] ?? `About ${guid}.`}</description></item>`;
    const body = feed ? `<?xml version="1.0"?><rss version="2.0"><channel><title>${show}</title>${episodes[show].map(item).join('')}</channel></rss>`
      : `<html><head><title>${url.slice(url.lastIndexOf('/') + 1)}</title></head><body><article>Words of ${url}</article></body></html>`;
    return { status: 200, statusText: 'OK', ok: true, url, headers: new Headers({ 'content-type': feed ? 'application/rss+xml' : 'text/html' }), body: Buffer.from(body) };
  };
  const run = async () => {
    const meta = await loadActivePublishedWorksSource(engine, id);
    const result = await runPublishedWorksSync(engine, id, parsePublishedWorksSourceConfig(meta.config, meta.local_path ?? ''), {}, { http });
    await settleConnectorWrites(engine, id);
    return result;
  };
  await run();
  const titles = (await engine.executeRaw<{ title: string }>('SELECT title FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY title', [id])).map((r) => r.title);
  expect(titles).toEqual(['one-1', 'two-1']);
  return { id, about, http, run };
}

describe('one episode page edited through gbrain, on a managed brain', () => {
  test('keeps the edit when the feed changes, and takes the feed\'s version once asked to', () => withEnv(env, async () => {
    for (const engine of engines) {
      const o = await twoShows(engine);
      const ctx = { engine, config: { engine: engine.kind }, sourceId: o.id, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
      const [{ slug }] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = $1 AND title = 'one-1'", [o.id]) as [{ slug: string }];
      const page = async () => (await engine.readPageSnapshot(slug, { sourceId: o.id }))!;
      Object.assign(o.about, { 'one-1': 'Second version of one.', 'two-1': 'Second version of two.' });
      expect(await o.run()).toMatchObject({ status: 'synced', modified: 2 });
      expect((await page()).page.compiled_truth).toContain('Second version of one.');
      const before = await page();
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), expected_revision: before.revision,
        content: serializePageToMarkdown({ ...before.page, compiled_truth: before.page.compiled_truth + NOTE }, before.tags) } });
      await settleConnectorWrites(engine, o.id);
      const edited = (await page()).page.compiled_truth;
      Object.assign(o.about, { 'one-1': 'Third version of one.', 'two-1': 'Third version of two.' });
      expect(await o.run()).toMatchObject({ status: 'synced', modified: 1, keptEdited: [slug] });
      expect((await page()).page.compiled_truth).toBe(edited);
      expect(edited).toContain('Quote the second answer');
      expect((await worksRefresh(engine, o.id, slug, { http: o.http }, { replaceEdited: true })).status).toBe('modified');
      await settleConnectorWrites(engine, o.id);
      expect((await o.run()).keptEdited).toBeUndefined();
      expect((await page()).page.compiled_truth).toContain('Third version of one.');
      expect((await page()).page.compiled_truth).not.toContain('Quote the second answer');
      expect((await engine.getVersions(slug, { sourceId: o.id })).map((v) => v.compiled_truth)).toContain(edited);
    }
  }), 180_000);

  test('a link somebody adds is not an edit: the page follows the feed and keeps the link', () => withEnv(env, async () => {
    for (const engine of engines) {
      const o = await twoShows(engine);
      const ctx = { engine, config: { engine: engine.kind }, sourceId: o.id, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
      const slugs = (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY title', [o.id])).map((r) => r.slug);
      const [slug, other] = slugs as [string, string];
      const body = async () => (await engine.readPageSnapshot(slug, { sourceId: o.id }))!.page.compiled_truth;
      await operationsByName.add_link!.handler(ctx, { from: slug, to: other, context: 'Same guest' });
      await settleConnectorWrites(engine, o.id);
      expect(await body()).toContain('| Same guest |');
      for (const version of ['Second', 'Third']) {
        o.about['one-1'] = `${version} version of one.`;
        expect(await o.run()).toMatchObject({ status: 'synced', modified: 1 });
        expect(await body()).toContain(`${version} version of one.`);
        expect(await body()).toContain('| Same guest |');
        expect((await body()).match(/^## Links$/gm)).toHaveLength(1);
      }
      expect((await engine.getLinks(slug, { sourceId: o.id })).filter((l) => l.to_slug === other)).toHaveLength(1);
      expect((await o.run()).keptEdited).toBeUndefined();
    }
  }), 180_000);
});
