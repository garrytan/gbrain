/**
 * #13336: a work the owner removed stays removed. On a managed brain `--reset-checkpoint` empties the cursor's copy of
 * the removals, so the separate record has to outlive a week with no sync.
 * Synthetic feed, mocked HTTP. Real PGLite, and real Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { SyncOpts } from '../src/commands/sync.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { parsePublishedWorksSourceConfig } from '../src/core/published-works/source-config.ts';
import { runPublishedWorksSync } from '../src/core/published-works/sync.ts';
import type { HttpFetchFn } from '../src/core/published-works/types.ts';
import { worksList, worksRemove } from '../src/core/published-works/works-ops.ts';
import { createConnectorFixture, options } from './helpers/connector-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title>Acme Blog</title>
  <item><guid>b1</guid><link>https://acme-example.com/posts/retracted</link><title>Retracted Post</title><pubDate>Mon, 16 Mar 2026 12:00:00 GMT</pubDate><description>An essay.</description></item>
  <item><guid>b2</guid><link>https://acme-example.com/posts/kept</link><title>Kept Post</title><pubDate>Tue, 17 Mar 2026 12:00:00 GMT</pubDate><description>Another essay.</description></item>
</channel></rss>`;
const http: HttpFetchFn = async req => ({ status: 200, statusText: 'OK', ok: true, headers: new Headers({ 'content-type': 'application/xml' }), url: req.url, body: Buffer.from(FEED) });

describe('published works removed by the owner', () => {
  const fixture = createConnectorFixture();
  beforeAll(fixture.setup, 180_000);
  afterAll(fixture.teardown, 60_000);

  for (const [i, backend] of fixture.backends.entries()) test(`stay removed when the checkpoint is reset after a week with no sync (${backend})`, async () => {
    const engine = fixture.engines[i]!;
    await withEnv(fixture.env, async () => {
      const config = { kind: 'published-works', pw_record: 'database', pw_feeds: [{ feed_id: 'blog-1', kind: 'blog', fetch_url: 'https://acme-example.com/feed.xml',
        display_url: 'https://acme-example.com/feed.xml', ownership: 'solo', role: 'author', subtype: 'article', added_at: '2026-03-01T00:00:00.000Z' }] };
      const { id } = await fixture.boundSource(engine, config);
      const cfg = parsePublishedWorksSourceConfig(config, '');
      const sync = (opts: Partial<SyncOpts> = {}) => runPublishedWorksSync(engine, id, cfg, { ...options, ...opts } as SyncOpts, { http });
      const live = async () => (await engine.executeRaw<{ title: string }>('SELECT title FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY title', [id])).map(r => r.title);
      await sync();
      expect(await live()).toEqual(['Kept Post', 'Retracted Post']);
      const { slug } = (await worksList(engine, { sourceId: id })).sources[0]!.works.find(w => w.title === 'Retracted Post')!;
      await worksRemove(engine, id, slug, 'retracted');
      expect(await live()).toEqual(['Kept Post']);

      await engine.executeRaw("UPDATE op_checkpoints SET updated_at=now() - interval '8 days'");
      await purgeStaleCheckpoints(engine);
      await sync({ resetCheckpoint: true });
      expect(await live()).toEqual(['Kept Post']);
      expect((await worksList(engine, { sourceId: id, excluded: true })).sources[0]!.excluded.map(w => w.slug)).toEqual([slug]);
    });
  }, 120_000);
});
