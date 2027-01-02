/**
 * #13604: a published-works page was keyed by its item's link alone. A podcast that puts the show's home page in every
 * episode, or a changelog whose entries link to one page with an anchor, was kept as one page: each item was written over
 * the one before it on every sync, and the page could carry another episode's transcript. And names were compared by a-z
 * and 0-9 only, so an owner with a Cyrillic or Japanese name did not match their own feed.
 * Protects: a page per item, unchanged by the next sync; the page, or the removal, of the item that had the link first;
 * names in any script, whole words only. Synthetic feeds, faked HTTP. PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseFeedXml } from '../src/core/published-works/feed-parse.ts';
import { buildEntityMatcherIndex, linkPublishedWork, matchesOwnerName, ownFeedAuthorMatches, type LinkableEntity } from '../src/core/published-works/linker.ts';
import { loadActivePublishedWorksSource } from '../src/core/published-works/lock.ts';
import { parsePublishedWorksSourceConfig } from '../src/core/published-works/source-config.ts';
import { loadPublishedWorksState, runPublishedWorksSync, savePublishedWorksState, writeDurableSuppressions } from '../src/core/published-works/sync.ts';
import type { FeedConfig, HttpFetchFn, SuppressionRecord, WorkRecord } from '../src/core/published-works/types.ts';
import { computeWorkKey } from '../src/core/published-works/url-resolve.ts';
import { worksRefresh, worksRemove, worksRestore } from '../src/core/published-works/works-ops.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const FEED: FeedConfig = {
  feed_id: 'pod-example', kind: 'podcast', fetch_url: 'https://show.example.com/feed.xml', display_url: 'https://show.example.com/feed.xml',
  ownership: 'solo', role: 'host', subtype: 'podcast', added_at: '2026-01-01T00:00:00.000Z',
};
interface Episode { n: number; link?: string; title?: string; guid?: boolean; captions?: boolean }
const item = ({ n, link = 'https://show.example.com/', title = `Episode ${n}`, guid = true, captions }: Episode) =>
  `<item>${guid ? `<guid isPermaLink="false">episode-${n}</guid>` : ''}${link ? `<link>${link}</link>` : ''}<title>${title}</title><pubDate>0${n} Jun 2026 08:00:00 GMT</pubDate><description>Notes of episode ${n}.</description>${
    captions ? `<podcast:transcript url="https://show.example.com/t/${n}.vtt" type="text/vtt"/>` : ''}</item>`;
const rss = (...episodes: Episode[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Example Show</title><link>https://show.example.com</link>${episodes.map(item).join('')}</channel></rss>`;

for (const backend of testBackends()) describe(`${backend}: feed items that share a link`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => { ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined)); }, 180_000);
  afterAll(async () => { await close(); });

  /** A source that follows a show of its own; `sync` reads a feed with these episodes, newest first. */
  async function follow(id: string, link?: string) {
    await addSource(engine, { id, publishedWorks: { record: 'database', feeds: [FEED] } });
    const meta = await loadActivePublishedWorksSource(engine, id);
    const cfg = parsePublishedWorksSourceConfig(meta.config, '');
    const http = (episodes: Episode[]): HttpFetchFn => async ({ url }) => {
      const vtt = /\/t\/(\d+)\.vtt$/.exec(url);
      return { status: 200, statusText: 'OK', ok: true, url, headers: new Headers({ 'content-type': vtt ? 'text/vtt' : 'application/rss+xml' }),
        body: Buffer.from(vtt ? `WEBVTT\n\n00:00.000 --> 00:02.000\nSPOKEN_IN_${vtt[1]}\n` : rss(...episodes.map(episode => ({ ...(link ? { link: `${link}#v${episode.n}` } : {}), ...episode })))) };
    };
    const state = () => loadPublishedWorksState(engine, id, meta.incarnation, cfg, null);
    return {
      sync: (...episodes: Array<number | Episode>) => runPublishedWorksSync(engine, id, cfg, {}, { http: http(episodes.map(e => (typeof e === 'number' ? { n: e } : e))) }),
      http: http([]),
      pages: () => engine.executeRaw<{ slug: string; title: string; text: string }>('SELECT slug, title, compiled_truth AS text FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY title', [id]),
      titles: async () => (await engine.executeRaw<{ title: string }>('SELECT title FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY title', [id])).map(row => row.title),
      /** What an earlier release left: a record without the item's own id; or nothing, as after --reset-checkpoint. */
      records: async (change: (works: Record<string, WorkRecord>, removed: Record<string, SuppressionRecord>) => void) => {
        const { state: current, cursorKey } = await state();
        change(current.works, current.suppressions);
        await writeDurableSuppressions(engine, id, meta.incarnation, current.suppressions);
        await savePublishedWorksState(engine, id, meta.incarnation, cursorKey, current, null, { final: true });
      },
    };
  }

  test('a show whose episodes all link to its home page has a page per episode, each with its own transcript', async () => {
    const show = await follow('home-link');
    const feed: Episode[] = [{ n: 3, captions: true }, { n: 2 }, { n: 1 }];
    expect(await show.sync(...feed)).toMatchObject({ added: 3, modified: 0 });
    expect(await show.titles()).toEqual(['Episode 1', 'Episode 2', 'Episode 3']);
    expect((await show.pages()).map(page => page.text.includes('SPOKEN_IN_3'))).toEqual([false, false, true]);
    expect(await show.sync(...feed)).toMatchObject({ added: 0, modified: 0 });
  }, 120_000);

  test('the first entry of a changelog keeps its page when others come out, also under a new title, and the last one left is not written over it', async () => {
    const log = await follow('changelog', 'https://example.com/a/changelog');
    await log.sync(1);
    const [first] = await log.pages();
    await log.sync(2, { n: 1, title: 'Episode 1, corrected' });
    expect(await log.titles()).toEqual(['Episode 1, corrected', 'Episode 2']);
    expect((await log.pages())[0]!.slug).toBe(first!.slug);
    await log.sync(2);
    await log.sync(3);
    await log.sync({ n: 1, title: 'Episode 1, corrected' });
    expect(await log.titles()).toEqual(['Episode 1, corrected', 'Episode 2', 'Episode 3']);
  }, 120_000);

  test('a record from an earlier release, or none after a reset, still finds the page of the entry it names', async () => {
    const log = await follow('older', 'https://example.com/b/changelog');
    await log.sync(1);
    await log.records(works => { for (const work of Object.values(works)) delete work.own_key; });
    await log.sync(2, 1);
    await log.records(works => { for (const key of Object.keys(works)) delete works[key]; });
    await log.sync(3, 2, 1);
    await log.records(works => { for (const key of Object.keys(works)) delete works[key]; });
    await log.sync(2);
    expect(await log.titles()).toEqual(['Episode 1', 'Episode 2', 'Episode 3']);
  }, 120_000);

  test('the one page an earlier release kept for a show, with an unknown episode\'s transcript, goes to no episode', async () => {
    const show = await follow('mixed', 'https://example.com/c/show');
    await show.sync({ n: 1, captions: true });
    await show.records(works => { for (const work of Object.values(works)) delete work.own_key; });
    await show.sync(2, { n: 1 });
    expect(await show.titles()).toEqual(['Episode 1', 'Episode 1', 'Episode 2']);
    expect((await show.pages()).filter(page => page.text.includes('SPOKEN_IN_1'))).toHaveLength(1);
  }, 120_000);

  test('a removed entry stays removed when another with its link comes out, and comes back on request', async () => {
    const log = await follow('removed', 'https://example.com/d/changelog');
    await log.sync(1);
    const [first] = await log.pages();
    await worksRemove(engine, 'removed', first!.slug);
    await log.sync(2, 1);
    expect(await log.titles()).toEqual(['Episode 2']);
    await worksRestore(engine, 'removed', first!.slug);
    await log.sync(2, 1);
    expect(await log.titles()).toEqual(['Episode 1', 'Episode 2']);
  }, 120_000);

  test('a page removed by an earlier release, which did not say whose it was, brings none of them back by itself', async () => {
    const show = await follow('removed-before', 'https://example.com/g/show');
    await show.sync(1);
    const [page] = await show.pages();
    await worksRemove(engine, 'removed-before', page!.slug);
    await show.records((_works, removed) => { for (const tombstone of Object.values(removed)) delete tombstone.work; });
    await show.sync(2, 1);
    expect(await show.titles()).toEqual([]);
  }, 120_000);

  test('works refresh leaves such a page to its feed instead of reading the shared address into it', async () => {
    const log = await follow('refresh', 'https://example.com/e/changelog');
    await log.sync(2, 1);
    const before = await log.pages();
    for (const page of before) expect((await worksRefresh(engine, 'refresh', page.slug, { http: log.http })).status).toBe('updated_on_next_sync');
    expect(await log.pages()).toEqual(before);
    await log.sync(1);
    await log.sync(2, 1);
    const [first, second] = await log.pages();
    await worksRemove(engine, 'refresh', second!.slug);
    const show = await follow('refresh-home');
    await show.sync(1);
    await show.records(works => { for (const [key, work] of Object.entries(works)) { delete works[key]; delete work.own_key; works[computeWorkKey({ displayUrl: work.display_url })] = { ...work, work_key: computeWorkKey({ displayUrl: work.display_url }) }; } });
    await show.sync(1);
    for (const page of await show.pages()) expect((await worksRefresh(engine, 'refresh-home', page.slug, { http: show.http })).status).toBe('updated_on_next_sync');
    expect((await worksRefresh(engine, 'refresh', first!.slug, { http: log.http })).status).toBe('updated_on_next_sync');
  }, 120_000);
});

for (const backend of testBackends()) test(`${backend}: a feed held for its owner's name comes in with the next sync once that name matches, also after a failed request`, async () => {
  const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined);
  try {
    const author = 'Анна Примерова', day = 86_400_000, start = Date.now() + day;
    const owner = (aliases: string[]) => engine.putPage('people/anna', { type: 'person', title: 'Owner Example', compiled_truth: 'The owner.', timeline: '', frontmatter: { aliases } });
    await owner([]);
    await addSource(engine, { id: 'held', publishedWorks: { record: 'database', ownerSlug: 'default:people/anna', feeds: [FEED] } });
    const cfg = parsePublishedWorksSourceConfig((await loadActivePublishedWorksSource(engine, 'held')).config, '');
    const body = rss({ n: 2 }, { n: 1 }).replace('<channel>', `<channel><itunes:author xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">${author}</itunes:author>`);
    let asked = 0, status = 200;
    const http: HttpFetchFn = async ({ url }) => { asked++; return { status, statusText: '', ok: status === 200, url, headers: new Headers({ 'content-type': 'application/rss+xml' }), body: Buffer.from(status === 200 ? body : '') }; };
    const sync = (n: number) => runPublishedWorksSync(engine, 'held', cfg, {}, { http, now: () => start + n * day });
    const pages = async () => (await engine.executeRaw(`SELECT 1 FROM pages WHERE source_id = 'held' AND deleted_at IS NULL`)).length;
    for (let n = 0; n < 10; n++) await sync(n);
    const before = asked;
    await sync(10);
    expect([asked, await pages()]).toEqual([before, 0]);
    await owner([author]);
    status = 500;
    await sync(11);
    expect([asked > before, await pages()]).toEqual([true, 0]);
    status = 200;
    await sync(12);
    expect(await pages()).toBe(2);
  } finally { await close(); }
}, 180_000);

describe('the key of a feed item', () => {
  const keys = (...episodes: Episode[]) => parseFeedXml(rss(...episodes), 'application/rss+xml', FEED).items;
  test('control: an item with a link of its own is keyed by it, and one listed twice is one work', () => {
    const link = (n: number) => `https://show.example.com/episodes/${n}`;
    const items = keys({ n: 2, link: link(2) }, { n: 1, link: link(1) }, { n: 1, link: link(1) });
    expect(items.map(i => i.work_key)).toEqual([2, 1, 1].map(n => computeWorkKey({ displayUrl: link(n) })));
    expect(items.some(i => i.shares_link)).toBe(false);
  });
  test('Atom entries share a link too, and without an id the title and the day tell items apart', () => {
    const entry = (v: number) => `<entry><id>tag:example.com,2026:${v}</id><title>Version ${v}</title><link rel="alternate" href="https://example.com/changelog#v${v}"/><updated>2026-06-0${v}T08:00:00Z</updated></entry>`;
    const atom = parseFeedXml(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Changelog</title>${entry(2)}${entry(1)}</feed>`, 'application/atom+xml', { ...FEED, kind: 'blog' }).items;
    for (const items of [atom, keys({ n: 2, guid: false }, { n: 1, guid: false })]) {
      expect(items.every(i => i.shares_link)).toBe(true);
      expect(new Set(items.map(i => i.own_key)).size).toBe(2);
    }
  });
});

describe('names in any script', () => {
  const page = (type: string, slug: string, title: string): LinkableEntity => ({ sourceId: 'default', slug, type, subtype: null, title, aliases: [] });
  const index = buildEntityMatcherIndex([page('person', 'people/anna', 'Анна Примерова'), page('person', 'people/reiko', '山田例子'), page('person', 'people/ann', 'Ann Example'),
    page('company', 'companies/primer-cloud', 'Пример Cloud Services'), page('company', 'companies/test', 'テスト')]);
  const links = (title: string, description = '') => {
    const { features, discusses } = linkPublishedWork({ work_key: 'k', display_url: 'https://show.example.com/1', title, published_at: '2026-06-01', subtype: 'podcast', description },
      { origin: 'first_party', ownerRole: 'host', owner: null, index });
    return [...features, ...discusses];
  };
  const owner = (title: string) => ({ sourceId: 'default', slug: 'people/owner-example', title, aliases: [] });
  const isOwner = (name: string, title: string) => matchesOwnerName(name, owner(title));

  test('an owner matches a feed that carries the same name, and no other', () => {
    for (const name of ['Анна Примерова', '山田例子', 'Νίκος Παράδειγμα', 'Ann Example']) expect(isOwner(name, name), name).toBe(true);
    expect(isOwner('Борис Образцов', 'Анна Примерова')).toBe(false);
  });
  test('a feed the person added as their own is theirs by either name of a title in two scripts, and not by a Latin part that is no name of its own', () => {
    for (const [name, title] of [['Anna Example', 'Анна Примерова (Anna Example)'], ['Anna Example', 'Anna Example (Анна Примерова)'], ['Анна Примерова (Anna Example)', 'Анна Примерова'],
      ['Reiko Example', '山田例子 Reiko Example'], ['คุยกับAnn Example', 'Ann Example'], ['Ke\u02bbala Example', "Ke'ala Example"]] as const) expect(ownFeedAuthorMatches(name, owner(title)), title).toBe(true);
    for (const [name, title] of [['Example', 'Анна Example'], ['Beta', 'Ann Example (Beta)'], ['Boris Example', 'Анна Примерова (Anna Example)']] as const) expect(ownFeedAuthorMatches(name, owner(title)), title).toBe(false);
  });
  test('a company, city or topic in brackets after a name links nobody to the episodes that mention it', () => {
    const index = buildEntityMatcherIndex([page('person', 'people/anna', 'Анна Примерова (Acme Robotics)'), page('person', 'people/reiko', '山田例子 (Berlin)'), page('person', 'people/ivan', 'Иван Образцов (Marketing)'),
      page('person', 'people/john', 'John Sample (Widget Labs)'), page('person', 'people/boris', 'Борис Образцов'), page('company', 'companies/acme', 'Widget Works (startup)'), page('concept', 'concepts/summit', 'Summit (2026年)')]);
    const named = (title: string, description = '') => { const links = linkPublishedWork({ work_key: 'k', display_url: 'https://show.example.com/1', title, published_at: '2026-06-01', subtype: 'podcast', description },
      { origin: 'first_party', ownerRole: 'host', owner: null, index }); return [...links.features, ...links.discusses]; };
    for (const title of ['How Acme Robotics builds arms', 'A weekend in Berlin', 'News from Widget Labs', 'How a startup reached the summit']) expect(named(title), title).toEqual([]);
    expect(isOwner('Acme Robotics', 'Анна Примерова (Acme Robotics)')).toBe(false);
    expect(named('Small shops', 'Ten ideas for better marketing.')).toEqual([]);
    expect(named('Борис Образцов о книгах')).toEqual(['[[default:people/boris]]']);
  });
  test('people and companies named in an episode are linked by their whole name', () => {
    expect(links('Разговор: Анна Примерова')).toEqual(['[[default:people/anna]]']);
    expect(links('対談', '今日は山田例子さんと話します。')).toEqual(['[[default:people/reiko]]']);
    expect(links('Interview', 'With the team of Пример Cloud Services.')).toEqual(['[[default:companies/primer-cloud]]']);
    expect(links('With Ann Example.')).toEqual(['[[default:people/ann]]']);
  });
  test('a sign beside a name changes nothing: a trademark, an emoji, a footnote number', () => {
    for (const sign of ['™', '℠', '®', ' \u{1F399}\uFE0F', ' \u{1F3A7}', ' 1\uFE0F\u20E3'.slice(2), '²', ' ①']) {
      expect(isOwner(`Ann Example${sign}`, 'Ann Example'), sign).toBe(true);
      expect(isOwner('Ann Example', `Ann Example${sign}`), sign).toBe(true);
      expect(links(`Talking to Ann Example${sign} today`), sign).toEqual(['[[default:people/ann]]']);
    }
  });
  test('a part of a name or of a longer word is no link', () => {
    expect(links('Which cloud services to pick', 'A talk about cloud services.')).toEqual([]);
    expect(links('With Joann Examples', 'Марианна Примероване')).toEqual([]);
    expect(links('プログラミングコンテスト')).toEqual([]);
    expect(links('製品のテストをする')).toEqual(['[[default:companies/test]]']);
  });
});
