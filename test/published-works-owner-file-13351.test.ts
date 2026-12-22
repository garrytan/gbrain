/**
 * #13351: on a managed brain, one episode page whose file its owner edited is held by itself. The rest of its feed, every
 * feed after it and the rest of an import list still arrive. A lost lock or a replaced source still ends the run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLeaseLoss } from '../src/core/connectors/api-source.ts';
import { readAllSourceHolds } from '../src/core/connectors/item-holds-store.ts';
import { LockStolenError } from '../src/core/db-lock.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { opError, type OperationContext } from '../src/core/ops/contract.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { runWorksImport } from '../src/core/published-works/import-archive.ts';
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

async function twoShows(engine: BrainEngine, edit = true) {
  const about: Record<string, string> = {};
  const episodes: Record<Show, string[]> = { 'first-show': ['one-1'], 'second-show': ['two-1'] };
  const { id, dir } = await boundSource(engine, { kind: 'published-works', pw_record: 'git', federated: false,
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
  const sync = async () => (await run()).status;
  await sync();
  const titles = async () => (await engine.executeRaw<{ title: string }>('SELECT title FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY title', [id])).map((r) => r.title);
  expect(await titles()).toEqual(['one-1', 'two-1']);
  const [page] = await engine.executeRaw<{ source_path: string }>("SELECT source_path FROM pages WHERE source_id = $1 AND title = 'one-1'", [id]);
  const file = join(dir, page!.source_path);
  if (edit) appendFileSync(file, NOTE);
  return { id, about, episodes, http, run, sync, titles, edited: readFileSync(file, 'utf8'), readFile: () => readFileSync(file, 'utf8') };
}

describe('one episode page its owner edited, on a managed brain', () => {
  test('is held with its text untouched while every other episode arrives', () => withEnv(env, async () => {
    for (const engine of engines) {
      const o = await twoShows(engine);
      o.episodes['first-show'].push('one-2');
      o.episodes['second-show'].push('two-2');
      const statuses: string[] = [];
      for (let run = 0; run < 4; run++) statuses.push(await o.sync());
      expect(await o.titles()).toEqual(['one-1', 'one-2', 'two-1', 'two-2']);
      expect(statuses).toEqual(['partial', 'partial', 'partial', 'synced']);
      expect(((await readAllSourceHolds(engine, { sourceIds: [o.id] }))[0]?.held ?? []).map((h) => h.code)).toEqual(['file_database_drift']);
      expect(o.readFile()).toBe(o.edited);
    }
  }), 180_000);

  test('fails its own row of an import list, and the rows after it are imported', () => withEnv(env, async () => {
    for (const engine of engines) {
      const o = await twoShows(engine);
      const list = ['one-1', 'one-3', 'one-4'].map((guid) => `${SHOWS['first-show']}/${guid}`).join('\n');
      const result = await runWorksImport(engine, o.id, { filePath: 'urls.txt', rawBytes: Buffer.from(list) }, { http: o.http });
      await settleConnectorWrites(engine, o.id);
      expect(result).toMatchObject({ imported: 2, failed: 1 });
      expect(await o.titles()).toEqual(['one-1', 'one-3', 'one-4', 'two-1']);
      expect(o.readFile()).toBe(o.edited);
    }
  }), 180_000);

  // #13360
  test('edited through gbrain instead of its file: keeps the edit when the feed changes, and takes the feed\'s version once asked to', () => withEnv(env, async () => {
    for (const engine of engines) {
      const o = await twoShows(engine, false);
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
});

test('a lost lock and a source that was archived or replaced still end the run', () => {
  const refusal = (message: string, detail?: string, writeRequest?: unknown) => Object.assign(opError('source_changed', message, 'Retry.'), detail ? { detail } : {}, writeRequest ? { writeRequest } : {});
  expect(isLeaseLoss(new LockStolenError('gbrain-sync:essays'))).toBe(true);
  expect(isLeaseLoss(refusal('The connector source changed during the sweep.'))).toBe(true);
  expect(isLeaseLoss(refusal('The connector canonical file changed after admission.', 'file_database_drift', { id: 'w1' }))).toBe(true);
  for (const detail of ['file_database_drift', 'canonical_file_missing']) expect(isLeaseLoss(refusal('One page.', detail))).toBe(false);
});
