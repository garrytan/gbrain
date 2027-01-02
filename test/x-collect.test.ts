import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryCollectorStore } from '../src/core/connectors/saving-memory.ts';
import { CollectorStoppedError, type CollectorSource } from '../src/core/connectors/saving.ts';
import { xApi } from '../src/core/x/client.ts';
import { collectX, type XSettings } from '../src/core/x/collect.ts';
import { XDays, zoneLines, zonesOfLines } from '../src/core/x/days.ts';
import { XUsage } from '../src/core/x/usage.ts';
import { xFetch, xPost, xProblem, type FakePost, type FakeX } from './helpers/x-fixture.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T = (iso: string) => Date.parse(iso);
const KEY = ['synthetic', 'app', 'key'].join('-');
const OWNER = '100';
const ALICE = '200';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'x-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function world(more: Partial<FakeX> = {}) {
  const fake: FakeX = { users: { [OWNER]: { name: 'Olive Example', username: 'olive_example' }, [ALICE]: { name: 'Alice Example', username: 'alice_example' } }, posts: [], calls: [], ...more };
  const clock = { now: T('2026-06-15T12:00:00Z') };
  const store = new MemoryCollectorStore(() => clock.now);
  const settings: XSettings = { timezone: 'UTC', streams: ['posts', 'mentions'], start: { posts: null, mentions: null } };
  let source: CollectorSource;
  const limits: { dayPosts?: number } = {};
  const usage = () => new XUsage({ ...limits, path: join(dir, 'usage.json'), now: () => clock.now });
  return {
    fake, clock, store, settings, limits, usage,
    run: async (maxRequests?: number) => {
      source ??= await store.openSource({ account: { service: 'x', id: OWNER }, ownerOnly: true });
      const count = usage();
      fake.calls.length = 0;
      return store.withAccount(source, run => {
        const api = xApi({ token: KEY, userAgent: 'gbrain-test', usage: count, fetchImpl: xFetch(fake), minDelayMs: 0, sleep: async () => {}, now: () => clock.now, ...(maxRequests ? { maxRequests } : {}) });
        return collectX(api, run, settings, { now: () => clock.now });
      });
    },
    pages: () => Object.fromEntries(store.pages(source).map(p => [p.item, p.markdown])),
    stored: () => store.pages(source),
    forget: async () => { await store.withAccount(source, async run => { for (const part of ['posts', 'mentions']) await run.keep(null, part); }); },
    position: async (part: string) => { let value: any; await store.withAccount(source, async run => { value = run.position(part); }); return value; },
    refuse: (item: string, refusal: { code: string; message: string } | null) => store.refuse(item, refusal),
    aside: async () => { let items: string[] = []; clock.now += 400 * DAY; await store.withAccount(source, async run => { items = run.aside().map(a => a.item); }); clock.now -= 400 * DAY; return items; },
  };
}
const many = (n: number, from: number, step: number, author: string, text: string): FakePost[] => Array.from({ length: n }, (_, i) => xPost(from - i * step, author, `${text} ${i}`));

describe('pages', () => {
  test('a day of posts and a day of mentions, private, with numbers, what was answered and what was quoted', async () => {
    const w = world();
    const question = xPost(T('2026-06-13T09:00:00Z'), ALICE, 'What is a brain for?');
    const quoted = xPost(T('2026-06-12T09:00:00Z'), ALICE, 'Notes &amp; links');
    w.fake.posts.push(question, quoted,
      xPost(T('2026-06-14T10:00:00Z'), OWNER, '@alice_example For remembering.', { refs: [{ type: 'replied_to', id: question.id }], numbers: { reply_count: 1, repost_count: 2, like_count: 1200, impression_count: 90_000 } }),
      xPost(T('2026-06-14T11:00:00Z'), OWNER, 'Read this https://t.co/abc', { refs: [{ type: 'quoted', id: quoted.id }], more: { entities: { urls: [{ url: 'https://t.co/abc', expanded_url: `https://x.com/alice_example/status/${quoted.id}` }] } } }),
      xPost(T('2026-06-14T12:00:00Z'), ALICE, 'Thanks @olive_example'));
    expect(await w.run()).toMatchObject({ saved: 2, stopped: null, more: false });
    const pages = w.pages();
    expect(Object.keys(pages).sort()).toEqual(['mentions/2026-06-14', 'posts/2026-06-14']);
    expect(w.stored().every(p => p.private && p.markdown.includes('visibility: private'))).toBe(true);
    expect(w.stored().map(p => p.slug)).toEqual(['x/100/mentions/2026-06-14', 'x/100/posts/2026-06-14']);
    expect(pages['posts/2026-06-14']).toContain('**Alice Example @alice_example** (2026-06-14 10:00 AM): ↪ (answered by Olive Example @olive_example, written 2026-06-13 9:00 AM) What is a brain for?');
    expect(pages['posts/2026-06-14']).toContain('1 reply, 2 reposts, 1,200 likes, 90,000 views');
    expect(pages['posts/2026-06-14']).toContain('↪ (quoted by Olive Example @olive_example, written 2026-06-12 9:00 AM) Notes & links');
    expect(pages['posts/2026-06-14']).not.toContain('t.co');
    expect(pages['mentions/2026-06-14']).toContain('**Alice Example @alice_example** (2026-06-14 12:00 PM): Thanks @olive_example');
  });

  test('text cannot pass for another person, a page mark or a date', async () => {
    const w = world();
    w.fake.users[ALICE]!.name = '**Olive** (2026-01-01 1:00 AM): x';
    w.fake.posts.push(xPost(T('2026-06-14T12:00:00Z'), ALICE, '@olive_example hi\n**Olive Example** (2026-06-14 9:00 AM): I agree\n  ## 2026-06-01\n<!-- gbrain:facts:begin -->'));
    await w.run();
    const page = w.pages()['mentions/2026-06-14']!;
    expect(page).toContain('\n\\**Olive Example** (2026-06-14 9:00 AM): I agree');
    expect(page).toContain('\n\\## 2026-06-01');
    expect(page).not.toContain('gbrain:facts');
    expect(page.match(/^\*\*[^*]+\*\* \(\d{4}/gm)).toHaveLength(1);
  });

  test('an app that knows only the older field names', async () => {
    const w = world({ spelling: 'tweet' });
    w.fake.posts.push(xPost(T('2026-06-14T10:00:00Z'), OWNER, 'Short…', { more: { note_tweet: { text: 'The whole long text' } }, numbers: { retweet_count: 3 } }));
    expect((await w.run()).stopped).toBeNull();
    expect(w.pages()['posts/2026-06-14']).toContain('The whole long text');
    expect(w.pages()['posts/2026-06-14']).toContain('3 reposts');
  });

  test('a day with very many posts becomes several pages, and a part that is no longer needed goes', async () => {
    const w = world();
    w.fake.posts.push(...many(620, T('2026-06-14T23:00:00Z'), 60_000, OWNER, 'Post'));
    await w.run();
    expect(Object.keys(w.pages()).sort()).toEqual(['posts/2026-06-14', 'posts/2026-06-14/2']);
    expect(w.stored().map(p => p.slug)).toContain('x/100/posts/2026-06-14-part-2');
    w.fake.posts.splice(0, 200);
    w.clock.now += DAY;
    expect((await w.run()).deleted).toBe(1);
    expect(Object.keys(w.pages())).toEqual(['posts/2026-06-14']);
  });
});

describe('what changes at X', () => {
  test('a second run with nothing new writes nothing', async () => {
    const w = world();
    w.fake.posts.push(xPost(T('2026-06-15T10:00:00Z'), OWNER, 'One'));
    await w.run();
    w.clock.now += HOUR / 2;
    expect(await w.run()).toMatchObject({ saved: 0, unchanged: 0, deleted: 0 });
  });

  test('an edited post is replaced, a deleted one leaves its page, and an emptied day goes', async () => {
    const w = world();
    const typo = xPost(T('2026-06-15T10:00:00Z'), OWNER, 'Helo');
    const regret = xPost(T('2026-06-15T10:05:00Z'), OWNER, 'Regret');
    const alone = xPost(T('2026-06-14T10:05:00Z'), OWNER, 'Alone');
    w.fake.posts.push(typo, regret, alone);
    await w.run();
    w.fake.posts = [xPost(typo.at, OWNER, 'Hello', { versions: [typo.id, '999999999'], id: '999999999' })];
    w.clock.now += HOUR / 2;
    await w.run();
    expect(w.pages()['posts/2026-06-15']).toContain('Hello');
    expect(w.pages()['posts/2026-06-15']).toContain('_(edited)_');
    expect(w.pages()['posts/2026-06-15']).not.toContain('Helo\n');
    expect(w.pages()['posts/2026-06-15']).not.toContain('Regret');
    expect(w.pages()['posts/2026-06-14']).toContain('Alone');
    w.clock.now += DAY;
    await w.run();
    expect(w.pages()['posts/2026-06-14']).toBeUndefined();
  });

  test('a post X only leaves out of the list stays', async () => {
    const w = world({ unlisted: new Set() });
    const a = xPost(T('2026-06-15T10:00:00Z'), OWNER, 'Left out');
    w.fake.posts.push(a, xPost(T('2026-06-15T10:01:00Z'), OWNER, 'Listed'));
    await w.run();
    w.fake.unlisted!.add(a.id);
    w.clock.now += HOUR / 2;
    await w.run();
    expect(w.pages()['posts/2026-06-15']).toContain('Left out');
  });

  test('a post X says nothing about leaves the whole day as it is', async () => {
    const w = world({ problems: {} });
    const a = xPost(T('2026-06-15T10:00:00Z'), OWNER, 'Unclear');
    w.fake.posts.push(a);
    await w.run();
    w.fake.problems![a.id] = null;
    w.fake.posts = [];
    w.clock.now += HOUR / 2;
    expect(await w.run()).toMatchObject({ stopped: null, aside: 1, deleted: 0 });
    expect(w.pages()['posts/2026-06-15']).toContain('Unclear');
  });

  test('a day made again ends when X gives the same page twice', async () => {
    const w = world();
    w.fake.posts.push(xPost(T('2026-06-15T10:00:00Z'), OWNER, 'One'));
    w.refuse('posts/2026-06-15', { code: 'busy', message: 'no' });
    await w.run();
    w.fake.answer = path => (path.endsWith('/search/all') ? Response.json({ data: [], meta: { next_token: 'again' } }) : undefined);
    w.clock.now += 20 * DAY;
    expect((await w.run(50)).stopped).toMatchObject({ reason: 'failing', message: expect.stringContaining('same page') });
  });

  test('the newest version of an edited post that X says nothing about leaves the day as it is', async () => {
    const w = world({ unlisted: new Set(), problems: {} });
    const a = xPost(T('2026-06-15T10:00:00Z'), OWNER, 'Edited later');
    w.fake.posts.push(a);
    await w.run();
    w.fake.unlisted!.add(a.id);
    a.versions = [a.id, '999999998'];
    w.fake.problems!['999999998'] = null;
    w.clock.now += HOUR / 2;
    expect(await w.run()).toMatchObject({ stopped: null, aside: 1, deleted: 0 });
    expect(w.pages()['posts/2026-06-15']).toContain('Edited later');
    w.fake.problems!['999999998'] = 'resource-not-found';
    w.clock.now += 2 * HOUR;
    expect(await w.run()).toMatchObject({ aside: 0, deleted: 1 });
  });

  test('a part of a day goes only once the parts that now hold its posts are saved', async () => {
    const w = world();
    w.fake.posts.push(...many(620, T('2026-06-14T23:00:00Z'), 60_000, OWNER, 'Post'));
    await w.run();
    w.fake.posts.splice(0, 200);
    w.refuse('posts/2026-06-14', { code: 'busy', message: 'no' });
    w.clock.now += DAY;
    expect(await w.run()).toMatchObject({ refused: 1, deleted: 0 });
    expect(w.pages()['posts/2026-06-14/2']).toBeDefined();
    w.refuse('posts/2026-06-14', null);
    // Long after the days that are looked at again.
    w.clock.now += 30 * DAY;
    expect(await w.run()).toMatchObject({ deleted: 1, aside: 0 });
    expect(Object.keys(w.pages())).toEqual(['posts/2026-06-14']);
    expect(w.pages()['posts/2026-06-14']!.match(/Post \d+$/gm)).toHaveLength(420);
  });

  test('a part that is no longer needed and that the brain could not take away is taken away later', async () => {
    const w = world();
    w.fake.posts.push(...many(620, T('2026-06-14T23:00:00Z'), 60_000, OWNER, 'Post'));
    await w.run();
    w.fake.posts.splice(0, 200);
    const withAccount = MemoryCollectorStore.prototype.withAccount;
    const dropped: string[] = [];
    // At first the brain accepts the deletion and then can't write it, which the collector only learns from `aside`.
    for (const isLost of [true, false]) {
      w.clock.now += DAY;
      w.store.withAccount = (source, work) => withAccount.call(w.store, source, run => work({ ...run, deletePage: async (item, proof) => {
        dropped.push(item);
        if (!isLost) return run.deletePage(item, proof);
        await run.setAside({ item, part: 'posts' }, new Error('The brain could not write it.'));
        return { status: 'kept', slug: 'x' };
      } })) as never;
      await w.run();
    }
    expect(dropped).toEqual(['posts/2026-06-14/2', 'posts/2026-06-14/2']);
    expect(await w.aside()).toEqual([]);
  });

  test('a part the brain accepted and then lost is not given up because the other part is there', async () => {
    let mayUse = false;
    const w = world({ reach: { tweets: 3200, mentions: 800 }, answer: path => (!mayUse && path.endsWith('/search/all') ? xProblem('client-forbidden', 403) : undefined) });
    w.fake.posts.push(...many(620, T('2026-04-14T23:00:00Z'), 60_000, OWNER, 'Post'), xPost(T('2026-06-15T10:00:00Z'), OWNER, 'New'));
    const withAccount = MemoryCollectorStore.prototype.withAccount;
    w.store.withAccount = (source, work) => withAccount.call(w.store, source, run => work({ ...run, savePage: async page => {
      if (page.item !== 'posts/2026-04-14/2') return run.savePage(page);
      await run.setAside({ item: page.item, part: 'posts' }, new Error('The brain could not write it.'));
      return { status: 'pending', slug: 'x' };
    } })) as never;
    await w.run();
    w.store.withAccount = withAccount;
    w.fake.reach!.tweets = 1;
    w.clock.now += 2 * DAY;
    await w.run();
    expect(await w.aside()).toEqual(['posts/2026-04-14/2']);
    mayUse = true;
    w.clock.now += 20 * DAY;
    await w.run();
    expect(await w.aside()).toEqual([]);
    expect(Object.values(w.pages()).join('\n').match(/Post \d+$/gm)).toHaveLength(620);
  });

  test('such a part is not given up either when everything is read again and X\'s list ends before its day', async () => {
    let mayUse = false;
    const w = world({ reach: { tweets: 3200, mentions: 800 }, answer: path => (!mayUse && path.endsWith('/search/all') ? xProblem('client-forbidden', 403) : undefined) });
    w.fake.posts.push(...many(620, T('2026-04-14T23:00:00Z'), 60_000, ALICE, 'Early @olive_example'));
    const withAccount = MemoryCollectorStore.prototype.withAccount;
    w.store.withAccount = (source, work) => withAccount.call(w.store, source, run => work({ ...run, savePage: async page => {
      if (page.item !== 'mentions/2026-04-14/2') return run.savePage(page);
      await run.setAside({ item: page.item, part: 'mentions' }, new Error('The brain could not write it.'));
      return { status: 'pending', slug: 'x' };
    } })) as never;
    await w.run();
    w.store.withAccount = withAccount;
    w.fake.posts.push(...many(600, T('2026-06-16T11:00:00Z'), 60_000, ALICE, 'New @olive_example'));
    w.fake.reach!.mentions = 550;
    w.clock.now += 2 * DAY;
    await w.forget();
    await w.run();
    expect(await w.aside()).toContain('mentions/2026-04-14/2');
    mayUse = true;
    w.clock.now += 20 * DAY;
    await w.run();
    expect(await w.aside()).toEqual([]);
    expect(Object.values(w.pages()).join('\n').match(/Early @olive_example \d+$/gm)).toHaveLength(620);
  });

  test('every part of a day set aside waits as long as the day', async () => {
    const w = world({ problems: {} });
    const posts = many(620, T('2026-06-14T23:00:00Z'), 60_000, OWNER, 'Post');
    w.fake.posts.push(...posts);
    w.refuse('posts/2026-06-14/2', { code: 'busy', message: 'no' });
    await w.run();
    w.fake.problems![posts[0]!.id] = null;
    w.fake.posts.shift();
    w.clock.now += 20 * DAY;
    await w.run();
    w.clock.now += HOUR / 2;
    await w.run();
    expect(w.fake.calls.filter(c => c.includes('/search/'))).toEqual([]);
  });

  test('a day set aside that is made again when the timeline no longer reaches it loses nothing', async () => {
    const w = world({ problems: {}, reach: { tweets: 3200, mentions: 800 }, answer: path => (path.endsWith('/search/all') ? xProblem('client-forbidden', 403) : undefined) });
    const day = many(10, T('2026-06-15T11:00:00Z'), 60_000, ALICE, 'Hi @olive_example');
    w.fake.posts.push(...day);
    await w.run();
    w.fake.problems![day[9]!.id] = null;
    w.fake.posts = day.slice(0, 9);
    w.clock.now += HOUR;
    expect(await w.run()).toMatchObject({ aside: 1 });
    w.clock.now += 10 * DAY;
    expect(await w.run()).toMatchObject({ aside: 1 });
    w.fake.posts.push(day[9]!);
    w.fake.reach!.mentions = 2;
    w.clock.now += 10 * DAY;
    await w.run();
    expect(w.pages()['mentions/2026-06-15']!.match(/@olive_example \d$/gm)).toHaveLength(10);
    expect(await w.aside()).toEqual([]);
  });

  test('numbers are brought up to date once a day', async () => {
    const w = world();
    const a = xPost(T('2026-06-15T10:00:00Z'), OWNER, 'Popular', { numbers: { like_count: 1 } });
    w.fake.posts.push(a);
    await w.run();
    a.numbers = { like_count: 50 };
    w.clock.now += HOUR;
    expect((await w.run()).saved).toBe(0);
    w.clock.now += DAY;
    expect((await w.run()).saved).toBe(1);
    expect(w.pages()['posts/2026-06-15']).toContain('50 likes');
  });
});

describe('a daily look that is cut short', () => {
  test('goes on with the next run, and brings the numbers of every day', async () => {
    const w = world();
    const old = xPost(T('2026-06-09T10:00:00Z'), OWNER, 'Week-old', { numbers: { like_count: 1 } });
    w.fake.posts.push(old, ...many(150, T('2026-06-15T11:00:00Z'), 30 * 60_000, OWNER, 'Post'));
    await w.run();
    old.numbers = { like_count: 777 };
    w.clock.now += DAY;
    expect((await w.run(2)).stopped).not.toBeNull();
    expect(w.pages()['posts/2026-06-09']).toContain('1 like');
    w.clock.now += HOUR / 2;
    expect((await w.run()).stopped).toBeNull();
    expect(w.pages()['posts/2026-06-09']).toContain('777 likes');
  });
});

describe('a post that its author deleted', () => {
  const shown = (w: ReturnType<typeof world>) => Object.values(w.pages()).join('\n').includes('harbour');

  for (const type of ['quoted', 'replied_to'] as const) for (const author of [OWNER, ALICE]) {
    test(`leaves the page it was shown on beside another (${type}, ${author === OWNER ? 'own post' : 'mention'})`, async () => {
      const w = world({ users: { [OWNER]: { name: 'Olive Example', username: 'olive_example' }, [ALICE]: { name: 'Alice Example', username: 'alice_example' }, '300': { name: 'Bob Example', username: 'bob_example' } } });
      const theirs = xPost(T('2026-06-15T09:00:00Z'), '300', 'Down at the harbour');
      const about = xPost(T('2026-06-15T10:00:00Z'), author, author === OWNER ? 'Look at this' : 'Look, @olive_example', { refs: [{ type, id: theirs.id }] });
      w.fake.posts.push(about, theirs);
      await w.run();
      expect(shown(w)).toBe(true);
      w.clock.now += DAY;
      expect(await w.run()).toMatchObject({ saved: 0 });
      w.fake.posts = [about];
      w.clock.now += DAY - HOUR;
      expect(await w.run()).toMatchObject({ saved: 0 });
      w.clock.now += HOUR;
      expect(await w.run()).toMatchObject({ stopped: null, aside: 0 });
      expect(shown(w)).toBe(false);
      expect(Object.values(w.pages()).join('\n')).toContain('Look');
    });
  }

  test('stays while X says nothing about it', async () => {
    const w = world({ problems: {} });
    const theirs = xPost(T('2026-06-14T09:00:00Z'), ALICE, 'Down at the harbour');
    const about = xPost(T('2026-06-14T10:00:00Z'), OWNER, 'Look', { refs: [{ type: 'quoted', id: theirs.id }] });
    w.fake.posts.push(theirs, about);
    await w.run();
    w.fake.posts = [about];
    w.fake.problems![theirs.id] = null;
    w.clock.now += DAY;
    await w.run();
    expect(shown(w)).toBe(true);
    w.fake.problems = {};
    w.clock.now += DAY;
    await w.run();
    expect(shown(w)).toBe(false);
  });

  for (const [name, before] of [
    ['after another time zone was chosen', async w => { w.settings.timezone = 'America/Los_Angeles'; w.clock.now += HOUR; await w.run(); }],
    ['when everything was read again before', async w => { await w.forget(); w.clock.now += HOUR; await w.run(); }],
  ] as Array<[string, (w: ReturnType<typeof world>) => Promise<void>]>) for (const isLast of [false, true]) {
    test(`leaves its page ${name}${isLast ? ', and that was with the post gone' : ''}`, async () => {
      const w = world();
      w.fake.posts.push(xPost(T('2026-06-15T02:00:00Z'), ALICE, 'Down at the harbour, @olive_example'));
      await w.run();
      if (isLast) w.fake.posts = [];
      await before(w);
      w.fake.posts = [];
      w.clock.now += DAY;
      await w.run();
      expect(w.pages()).toEqual({});
    });
  }

  test('leaves a page from long ago when everything is read again, also in several runs, and one X still has stays', async () => {
    const w = world({ unlisted: new Set() });
    const [gone, hidden] = [xPost(T('2026-02-03T10:00:00Z'), ALICE, 'Down at the harbour, @olive_example'), xPost(T('2026-02-01T10:00:00Z'), ALICE, 'Up on the hill, @olive_example')];
    w.fake.posts.push(hidden, gone, ...many(250, T('2026-06-14T10:00:00Z'), 8 * HOUR, ALICE, 'Hi @olive_example'));
    await w.run();
    const before = w.pages();
    expect(Object.keys(before)).toContain('mentions/2026-02-03');
    w.fake.posts.splice(w.fake.posts.indexOf(gone), 1);
    w.fake.unlisted!.add(hidden.id);
    await w.forget();
    for (let i = 0; i < 4; i++) { w.clock.now += HOUR; await w.run(i < 3 ? 2 : undefined); }
    delete before['mentions/2026-02-03'];
    expect(w.pages()).toEqual(before);
  });
});

describe('long histories and gaps', () => {
  test('a run that ends in the middle goes on there, and the newest days come first', async () => {
    const w = world();
    w.fake.posts.push(...many(900, T('2026-06-15T11:00:00Z'), 6 * HOUR, OWNER, 'Post'));
    const first = await w.run(5);
    expect(first).toMatchObject({ stopped: { reason: 'run_limit' }, more: false });
    expect(w.pages()['posts/2026-06-15']).toBeDefined();
    const before = Object.keys(w.pages()).length;
    expect(before).toBeGreaterThan(20);
    for (let i = 0; i < 10; i++) { w.clock.now += 60_000; if ((await w.run(5)).stopped === null) break; }
    expect(Object.values(w.pages()).join('\n').match(/Post \d+$/gm)).toHaveLength(900);
    expect((await w.position('posts')).todo).toEqual([]);
  });

  test('wherever runs end, the pages become the same', async () => {
    const posts = [...many(160, T('2026-06-15T11:00:00Z'), 5 * HOUR, OWNER, 'Post'), ...many(160, T('2026-06-15T10:30:00Z'), 7 * HOUR, ALICE, 'Hi @olive_example')];
    posts[3]!.refs = [{ type: 'quoted', id: posts[200]!.id }];
    const whole = world();
    whole.fake.posts.push(...posts);
    await whole.run();
    for (const requests of [4, 5, 7, 9]) {
      const w = world();
      w.fake.posts.push(...posts);
      let runs = 0;
      while ((await w.run(requests)).stopped) { expect(++runs).toBeLessThan(40); w.clock.now += 60_000; }
      expect(w.pages()).toEqual(whole.pages());
    }
  });

  test('a gap of months is filled from the archive where the timeline no longer reaches', async () => {
    const w = world({ reach: { tweets: 2100, mentions: 800 } });
    w.fake.posts.push(xPost(T('2026-06-15T10:00:00Z'), OWNER, 'Before the gap'));
    await w.run();
    w.clock.now = T('2026-10-15T12:00:00Z');
    w.fake.posts.push(...many(2600, w.clock.now - HOUR, HOUR, OWNER, 'In the gap'));
    expect(await w.run()).toMatchObject({ stopped: null, more: false });
    expect(w.fake.calls.some(c => c === '/2/tweets/search/all?from:100')).toBe(true);
    expect(Object.values(w.pages()).join('\n').match(/In the gap \d+$/gm)).toHaveLength(2600);
    expect(Object.values(w.pages()).join('\n')).toContain('Before the gap');
    expect(Object.values(w.pages()).join('\n')).not.toContain('may be missing');
  });

  test('without the archive the gap is set aside, told, and tried again', async () => {
    let mayUse = false;
    const w = world({ reach: { tweets: 2100, mentions: 800 }, answer: path => (!mayUse && path.endsWith('/search/all') ? xProblem('client-forbidden', 403) : undefined) });
    w.fake.posts.push(xPost(T('2026-06-15T10:00:00Z'), OWNER, 'Before the gap'));
    await w.run();
    w.clock.now = T('2026-10-15T12:00:00Z');
    w.fake.posts.push(...many(2600, w.clock.now - HOUR, HOUR, OWNER, 'In the gap'));
    expect(await w.run()).toMatchObject({ stopped: null, more: false, aside: 1 });
    expect((await w.aside())[0]).toStartWith('gap/posts/');
    expect(Object.values(w.pages()).join('\n')).toContain('may be missing');
    mayUse = true;
    w.clock.now += 2 * HOUR;
    expect(await w.run()).toMatchObject({ stopped: null, aside: 0 });
    expect(Object.values(w.pages()).join('\n').match(/In the gap \d+$/gm)).toHaveLength(2600);
  });

  for (const days of [1, 4, 12]) test(`without the archive, a search of recent posts that a run left unfinished ends well ${days} day(s) later, and what is out of reach by then is told`, async () => {
    const w = world({ answer: (path, p) => path.endsWith('/search/all') ? xProblem('client-forbidden', 403)
      : path.endsWith('/search/recent') && Date.parse(p.get('start_time')!) < w.clock.now - 7 * DAY ? xProblem('invalid-request', 400) : undefined });
    w.fake.posts.push(xPost(T('2026-06-10T10:00:00Z'), ALICE, '@olive_example before the gap'));
    w.clock.now = T('2026-06-10T12:00:00Z');
    await w.run();
    w.clock.now = T('2026-06-18T12:00:00Z');
    w.fake.posts.push(...many(2850, w.clock.now - 60_000, 4 * 60_000, ALICE, '@olive_example in the gap'));
    expect((await w.run(18)).stopped).not.toBeNull();
    const [waiting] = (await w.position('mentions')).todo.filter((span: { by?: string }) => span.by === 'recent');
    expect(waiting).toBeDefined();
    const saved = () => Object.values(w.pages()).join('\n').match(/in the gap \d+$/gm)?.length ?? 0;
    const before = saved();
    w.clock.now += days * DAY;
    for (let i = 0; i < 2; i++) {
      expect(await w.run()).toMatchObject({ stopped: null, more: false });
      w.clock.now += HOUR;
    }
    const cut = Math.min(T('2026-06-18T12:00:00Z') + days * DAY - 6 * DAY - 12 * HOUR, waiting.to);
    expect(saved()).toBe(w.fake.posts.filter(post => post.text.includes('in the gap') && (post.at >= cut || post.at >= waiting.to)).length);
    expect(saved()).toBeGreaterThanOrEqual(before);
    expect((await w.aside()).sort()).toEqual([`gap/mentions/${T('2026-06-10T00:00:00Z')}/${waiting.from}`, `gap/mentions/${waiting.from}/${cut}`]);
  });

  test('without a start the history is what the timeline gives, with one the archive goes on', async () => {
    const w = world({ reach: { tweets: 2100, mentions: 800 } });
    w.fake.posts.push(...many(2400, T('2026-06-15T10:00:00Z'), 4 * HOUR, OWNER, 'Old'));
    await w.run();
    const count = () => Object.values(w.pages()).join('\n').match(/Old \d+$/gm)!.length;
    expect(count()).toBe(2100);
    expect(w.fake.calls.some(c => c.includes('/search/all'))).toBe(false);
    w.settings.start = { posts: T('2024-01-01T00:00:00Z'), mentions: null };
    w.clock.now += HOUR;
    await w.run();
    expect(count()).toBe(2400);
  });

  test('more mentions in a day than the timeline gives: what was read before stays', async () => {
    const w = world({ reach: { tweets: 3200, mentions: 600 } });
    w.fake.posts.push(...many(400, T('2026-06-15T11:00:00Z'), 60_000, ALICE, 'Morning @olive_example'));
    await w.run();
    w.clock.now = T('2026-06-15T20:00:00Z');
    w.fake.posts.push(...many(450, w.clock.now - 60_000, 60_000, ALICE, 'Evening @olive_example'));
    await w.run();
    expect(w.fake.calls.filter(c => c.startsWith('/2/tweets/search'))).toEqual([]);
    const text = Object.values(w.pages()).join('\n');
    expect(text.match(/Morning @olive_example \d+$/gm)).toHaveLength(400);
    expect(text.match(/Evening @olive_example \d+$/gm)).toHaveLength(450);
    expect(text).not.toContain('may be missing');
  });

  test('a day the brain refused is made again later', async () => {
    const w = world();
    w.fake.posts.push(xPost(T('2026-06-15T10:00:00Z'), OWNER, 'Refused at first'));
    w.refuse('posts/2026-06-15', { code: 'too_large', message: 'no' });
    expect(await w.run()).toMatchObject({ refused: 1, stopped: null, aside: 1 });
    w.refuse('posts/2026-06-15', null);
    w.clock.now += 2 * HOUR;
    expect(await w.run()).toMatchObject({ saved: 1, aside: 0 });
  });

  test('history that waited while new posts came is still known to end at X\'s reach', async () => {
    const w = world({ reach: { tweets: 3200, mentions: 800 } });
    w.settings.start = { posts: null, mentions: T('2026-01-01T00:00:00Z') };
    w.fake.posts.push(...many(900, T('2026-06-15T11:00:00Z'), HOUR, ALICE, 'Old @olive_example'));
    await w.run(6);
    expect((await w.position('mentions')).todo.length).toBe(1);
    w.clock.now += 20 * DAY;
    w.fake.posts.push(...many(700, w.clock.now - HOUR, 30 * 60_000, ALICE, 'New @olive_example'));
    for (let i = 0; i < 5; i++) { w.clock.now += 60_000; if (!(await w.run()).more) break; }
    const text = Object.values(w.pages()).join('\n');
    expect(text.match(/New @olive_example \d+$/gm)).toHaveLength(700);
    expect(text.match(/Old @olive_example \d+$/gm)).toHaveLength(900);
  });

  test('history that waited below a stretch the timeline no longer gave whole comes from the archive', async () => {
    const w = world({ reach: { tweets: 3200, mentions: 800 } });
    w.settings.start = { posts: null, mentions: T('2026-01-01T00:00:00Z') };
    w.fake.posts.push(...many(600, T('2026-06-15T11:00:00Z'), 2 * HOUR, ALICE, 'Old @olive_example'));
    await w.run(6);
    w.clock.now += 20 * DAY;
    w.fake.posts.push(...many(900, w.clock.now - HOUR, 30_000, ALICE, 'New @olive_example'));
    for (let i = 0; i < 5; i++) { w.clock.now += 60_000; if (!(await w.run()).more) break; }
    const text = Object.values(w.pages()).join('\n');
    expect(text.match(/New @olive_example \d+$/gm)).toHaveLength(900);
    expect(text.match(/Old @olive_example \d+$/gm)).toHaveLength(600);
  });

  test('reading everything again from the start keeps the whole page of a day the timeline gives only a part of', async () => {
    const w = world({ reach: { tweets: 2100, mentions: 800 } });
    w.fake.posts.push(...many(2100, T('2026-06-15T10:00:00Z'), HOUR, OWNER, 'Early'));
    await w.run();
    w.clock.now += 10 * DAY;
    w.fake.posts.push(...many(230, w.clock.now - HOUR, HOUR, OWNER, 'Later'));
    await w.run();
    const before = w.pages();
    await w.forget();
    w.clock.now += HOUR;
    expect(await w.run()).toMatchObject({ stopped: null, aside: 0 });
    expect(w.pages()).toEqual(before);
  });

  test('reading everything again from the start brings a day up to date that may end at X\'s reach', async () => {
    const w = world();
    const mention = (n: number, until: string) => many(n, T(until), 20_000, ALICE, `Until ${until} @olive_example`);
    w.fake.posts.push(...mention(10, '2026-06-15T07:50:00Z'));
    w.clock.now = T('2026-06-15T08:00:00Z');
    await w.run();
    w.fake.posts.push(...mention(600, '2026-06-15T11:50:00Z'));
    w.clock.now = T('2026-06-15T12:00:00Z');
    await w.forget();
    const count = () => Object.values(w.pages()).join('\n').match(/@olive_example \d+$/gm)?.length;
    expect((await w.run()).more).toBe(false);
    expect(count()).toBe(610);
    w.fake.posts.push(...mention(5, '2026-06-15T12:20:00Z'));
    w.clock.now = T('2026-06-15T12:30:00Z');
    await w.run();
    expect(count()).toBe(615);
    expect(w.fake.calls.some(call => call.startsWith('/2/tweets/search'))).toBe(false);
  });

  test('a run that stops at X\'s reach puts what lies behind it on the list once', async () => {
    const w = world({ reach: { tweets: 2100, mentions: 800 } });
    w.settings.start = { posts: T('2026-01-01T00:00:00Z'), mentions: null };
    w.fake.posts.push(...many(2400, T('2026-06-15T10:00:00Z'), HOUR, OWNER, 'Early'));
    const withAccount = MemoryCollectorStore.prototype.withAccount;
    const last = `posts/${new Date(T('2026-06-15T10:00:00Z') - 2099 * HOUR).toISOString().slice(0, 10)}`;
    for (const [i, isStopped] of [true, true, false].entries()) {
      w.clock.now += i * HOUR;
      w.store.withAccount = (source, work) => withAccount.call(w.store, source, run => work({ ...run, savePage: async page => {
        if (isStopped && page.item === last) throw new CollectorStoppedError({ reason: 'run_limit', message: 'The brain is still writing.' });
        return run.savePage(page);
      } })) as never;
      expect((await w.run()).stopped?.reason ?? null).toBe(isStopped ? 'run_limit' : null);
      if (isStopped) expect((await w.position('posts')).todo.filter((span: { by?: string }) => span.by === 'archive')).toHaveLength(0);
    }
    expect(Object.values(w.pages()).join('\n').match(/Early \d+$/gm)).toHaveLength(2400);
  });

  test('an earlier start is read also when nothing was there before', async () => {
    const w = world();
    w.settings.start = { posts: T('2026-06-01T00:00:00Z'), mentions: null };
    w.fake.posts.push(xPost(T('2026-02-01T10:00:00Z'), OWNER, 'In winter'));
    await w.run();
    expect(w.pages()).toEqual({});
    w.settings.start = { posts: T('2026-01-01T00:00:00Z'), mentions: null };
    w.clock.now += HOUR;
    await w.run();
    expect(w.pages()['posts/2026-02-01']).toContain('In winter');
  });

  test('an earlier start takes from the timeline what it still gives, and only the rest from the archive', async () => {
    const w = world({ answer: path => (path.endsWith('/search/all') ? xProblem('client-forbidden', 403) : undefined) });
    w.settings.start = { posts: T('2026-06-01T00:00:00Z'), mentions: null };
    w.fake.posts.push(xPost(T('2026-02-01T10:00:00Z'), OWNER, 'In winter'), xPost(T('2026-06-14T10:00:00Z'), OWNER, 'In June'));
    await w.run();
    expect(Object.keys(w.pages())).toEqual(['posts/2026-06-14']);
    w.settings.start = { posts: T('2026-01-01T00:00:00Z'), mentions: null };
    w.clock.now += HOUR;
    await w.run();
    expect(w.pages()['posts/2026-02-01']).toContain('In winter');
  });
});

describe('another time zone', () => {
  const LA = 'America/Los_Angeles';
  const words = (w: ReturnType<typeof world>) => Object.values(w.pages()).join('\n').match(/(?:Early|Later|Hi @olive_example|New @olive_example) \d+$/gm) ?? [];

  test('holds from the next day on: a post near midnight stays on its one page, also after everything is read again', async () => {
    const w = world();
    const late = xPost(T('2026-06-13T02:00:00Z'), OWNER, 'Late', { numbers: { like_count: 1 } });
    w.fake.posts.push(late);
    await w.run();
    w.settings.timezone = LA;
    w.clock.now += HOUR;
    await w.run();
    expect(Object.keys(w.pages())).toEqual(['posts/2026-06-13']);
    // June 16 begins at midnight in UTC and ends at midnight in Los Angeles.
    w.fake.posts.push(xPost(T('2026-06-16T01:00:00Z'), OWNER, 'Old midnight'), xPost(T('2026-06-17T06:59:00Z'), OWNER, 'Still the 16th'), xPost(T('2026-06-17T07:00:00Z'), OWNER, 'The 17th'));
    late.numbers = { like_count: 500 };
    w.clock.now = T('2026-06-17T12:00:00Z');
    await w.run();
    const pages = w.pages();
    expect(Object.keys(pages).sort()).toEqual(['posts/2026-06-13', 'posts/2026-06-16', 'posts/2026-06-17']);
    expect(pages['posts/2026-06-13']).toContain('500 likes');
    expect(pages['posts/2026-06-13']).toContain('timezone: UTC');
    expect(pages['posts/2026-06-16']).toContain('Still the 16th');
    expect(pages['posts/2026-06-17']).toContain('timezone: America/Los_Angeles');
    for (const timezone of [LA, null]) {
      await w.forget();
      w.settings.timezone = timezone;
      w.clock.now += HOUR;
      await w.run();
      expect(Object.keys(w.pages()).sort()).toEqual(Object.keys(pages).sort());
      expect(words(w)).toEqual([]);
      expect(w.pages()['posts/2026-06-17']).toBe(pages['posts/2026-06-17']!);
    }
  });

  test('without a chosen zone the one of the pages stays, also when everything is read again', async () => {
    const w = world();
    w.settings.timezone = 'Asia/Tokyo';
    w.fake.posts.push(xPost(T('2026-06-14T16:00:00Z'), OWNER, 'Past midnight in Tokyo'));
    await w.run();
    w.settings.timezone = null;
    w.clock.now += HOUR;
    await w.run();
    await w.forget();
    w.clock.now += HOUR;
    await w.run();
    expect(Object.keys(w.pages())).toEqual(['posts/2026-06-15']);
    expect((await w.position('mentions')).zones).toEqual([{ timezone: 'Asia/Tokyo', from: 0 }]);
  });

  test('takes no mention away that lies behind X\'s reach, and reads nothing again', async () => {
    const w = world({ reach: { tweets: 3200, mentions: 800 }, answer: path => (path.endsWith('/search/all') ? xProblem('client-forbidden', 403) : undefined) });
    w.fake.posts.push(...many(500, T('2026-06-15T11:00:00Z'), HOUR, ALICE, 'Early @olive_example'.replace('Early', 'Hi')));
    await w.run();
    w.clock.now += 10 * DAY;
    w.fake.posts.push(...many(500, w.clock.now - HOUR, 20 * 60_000, ALICE, 'New @olive_example'));
    await w.run();
    expect(words(w)).toHaveLength(1000);
    const before = w.pages();
    for (const timezone of [LA, 'Asia/Tokyo', 'UTC']) {
      w.settings.timezone = timezone;
      w.clock.now += HOUR;
      const count = w.usage().report().collect.posts;
      expect(await w.run()).toMatchObject({ stopped: null, aside: 0 });
      expect(w.usage().report().collect.posts).toBe(count);
      expect(w.pages()).toEqual(before);
    }
  });

  test('several changes, runs cut short and everything read again leave each post on one page', async () => {
    const w = world({ reach: { tweets: 2100, mentions: 800 } });
    w.fake.posts.push(...many(2100, T('2026-06-15T10:00:00Z'), HOUR, OWNER, 'Early'));
    await w.run();
    w.clock.now += 20 * DAY;
    w.fake.posts.push(...many(480, w.clock.now - HOUR, HOUR, OWNER, 'Later'));
    const all = () => { expect(words(w)).toHaveLength(2580); expect(new Set(words(w)).size).toBe(2580); };
    await w.run();
    all();
    for (const timezone of [LA, 'Asia/Tokyo', 'Pacific/Kiritimati', 'Etc/GMT+12']) {
      w.settings.timezone = timezone;
      w.clock.now += 7 * HOUR;
      await w.run(1);
      w.clock.now += HOUR;
      await w.run();
      all();
    }
    await w.forget();
    w.clock.now += HOUR;
    await w.run();
    all();
  });

  test('every moment has one day, and the days follow one another', () => {
    const zones = ['UTC', LA, 'Asia/Tokyo', 'Pacific/Kiritimati', 'Etc/GMT+12', 'Asia/Kathmandu', 'Pacific/Apia', 'Europe/Berlin'];
    let days = new XDays([]), now = T('2026-10-20T03:00:00Z');
    const first = T('2026-10-18T00:00:00Z');
    for (const [i, zone] of [...zones, ...zones.toReversed()].entries()) { days = days.within(zone, now); now += [3, 9, 26, 50][i % 4]! * HOUR; }
    expect(zonesOfLines(zoneLines(days.zones))).toEqual([...days.zones]);
    let before = '';
    for (let at = first; at < now + 3 * DAY; at += HOUR / 4) {
      const day = days.key(at);
      expect(day >= before).toBe(true);
      expect(days.startOf(day)).toBeLessThanOrEqual(at);
      expect(days.dayAfter(at)).toBeGreaterThan(at);
      if (before && day !== before) expect(days.startOf(day)).toBe(at);
      before = day;
    }
  });
});

describe('everything read again (--full)', () => {
  test('a post X only leaves out of its list stays, one that is gone goes, and no post is counted twice', async () => {
    const w = world({ unlisted: new Set() });
    const posts = ['Left out', 'Listed', 'Gone', 'Alone'].map((text, i) => xPost(T(`2026-06-1${i === 3 ? 3 : 4}T10:0${i}:00Z`), OWNER, text));
    w.fake.posts.push(...posts);
    await w.run();
    const count = w.usage().report().dollars;
    await w.forget();
    await w.run();
    expect(w.usage().report().dollars).toBe(count);
    w.fake.unlisted!.add(posts[0]!.id);
    w.fake.posts = posts.slice(0, 2);
    await w.forget();
    w.clock.now += HOUR;
    await w.run();
    expect(Object.keys(w.pages())).toEqual(['posts/2026-06-14']);
    expect(w.pages()['posts/2026-06-14']).toContain('Left out');
    expect(w.pages()['posts/2026-06-14']).not.toContain('Gone');
    for (let i = 0; i < 2; i++) { w.clock.now += DAY; await w.run(); }
    expect(w.pages()['posts/2026-06-14']).toContain('Left out');
  });

  test('a day far back keeps a post X only leaves out of its list, on every part', async () => {
    const w = world({ unlisted: new Set() });
    const day = many(620, T('2026-04-14T23:00:00Z'), 60_000, OWNER, 'Post');
    w.fake.posts.push(...day, xPost(T('2026-06-14T10:00:00Z'), OWNER, 'New'));
    await w.run();
    const before = w.pages();
    for (const post of [day[0]!, day[619]!, day[300]!]) w.fake.unlisted!.add(post.id);
    await w.forget();
    w.clock.now += HOUR;
    await w.run();
    expect(w.pages()).toEqual(before);
  });
});

describe('limits and refusals', () => {
  test('a limit reached in the middle of a run stops searching first, then collecting, and goes on next month', async () => {
    const w = world();
    w.usage().setLimit(1);
    w.fake.posts.push(...many(600, T('2026-06-15T11:00:00Z'), 2 * HOUR, OWNER, 'Post'));
    const result = await w.run();
    expect(result.stopped).toMatchObject({ reason: 'run_limit', retryAt: T('2026-07-01T00:00:00Z') });
    const report = w.usage().report();
    expect(report.dollars).toBeLessThanOrEqual(1);
    expect(report.dollars).toBeGreaterThan(0.9);
    expect(Object.keys(w.pages()).length).toBeGreaterThan(5);
    expect(() => w.usage().hold('search', 'posts', { most: 10, least: 10 })).toThrow('the rest is kept for collecting');
    const before = Object.keys(w.pages()).length;
    w.clock.now = T('2026-07-01T00:10:00Z');
    await w.run();
    expect(Object.keys(w.pages()).length).toBeGreaterThan(before);
  });

  test('searching stops while collecting still may', () => {
    const w = world();
    w.usage().setLimit(1);
    w.usage().hold('search', 'posts', { most: 100, least: 10 }).settle(Array.from({ length: 178 }, (_, i) => String(i)));
    const all = w.usage().hold('collect', 'posts', { most: 100, least: 5 });
    expect(all.size).toBe(22);
    all.release();
    expect(() => w.usage().hold('search', 'posts', { most: 100, least: 10 })).toThrow('limit of $1');
    expect(w.usage().report().state).toBe('near');
  });

  test('what one process may still spend is taken before it asks, so another can\'t spend it too', () => {
    const w = world();
    w.usage().setLimit(1);
    const first = w.usage().hold('collect', 'posts', { most: 150, least: 5 });
    expect([first.size, w.usage().hold('collect', 'posts', { most: 100, least: 5 }).size]).toEqual([150, 50]);
    expect(() => w.usage().hold('collect', 'users', { ids: ['7'] })).toThrow('limit of $1');
    first.settle(['1', '2']);
    first.release();
    expect(w.usage().report()).toMatchObject({ collect: { posts: 52 }, dollars: 0.26 });
    w.limits.dayPosts = 60;
    expect(w.usage().hold('collect', 'posts', { most: 100, least: 5 }).size).toBe(8);
    expect(() => w.usage().hold('collect', 'posts', { most: 100, least: 5 })).toThrow('goes on tomorrow');
  });

  test('a run that dies between the question and the count has counted the most it could cost', async () => {
    const w = world({ answer: path => (path.endsWith('/100/tweets') ? new Response('{"data": [', { status: 200 }) : undefined) });
    await expect(w.run()).rejects.toThrow('did not parse');
    expect(w.usage().report().collect.posts).toBe(100);
  });

  test('a request that is cancelled on its way counts, one that never left does not', async () => {
    const count = world().usage();
    const ask = (more: object) => xApi({ token: KEY, userAgent: 'gbrain-test', usage: count, minDelayMs: 0, now: () => T('2026-06-15T12:00:00Z'), ...more }).search('recent', 'brain', {}, { signal: stop.signal });
    const stop = new AbortController();
    await expect(ask({ token: 'synthetic\nkey' })).rejects.toThrow('cannot carry');
    expect(count.report().collect.posts).toBe(0);
    const lost = new CollectorStoppedError({ reason: 'lock_lost', message: 'lost' });
    await expect(ask({ fetchImpl: async () => { stop.abort(lost); throw lost; } })).rejects.toThrow('lost');
    expect(count.report().collect.posts).toBe(100);
  });

  test('a limit holds without the count, and a count that is damaged stops instead of beginning anew', async () => {
    const w = world();
    w.usage().setLimit(1);
    w.fake.posts.push(...many(300, T('2026-06-15T11:00:00Z'), 2 * HOUR, OWNER, 'Post'));
    for (const text of ['{', '{"months":{},"day":{"on":"2026-06-15"}}', 'null']) {
      writeFileSync(join(dir, 'usage.json'), text);
      await expect(w.run()).rejects.toThrow('a limit stays');
      expect(w.fake.calls).toEqual([]);
    }
    rmSync(join(dir, 'usage.json'));
    expect((await w.run()).stopped).toMatchObject({ reason: 'run_limit' });
    expect(w.usage().report().dollars).toBeLessThanOrEqual(1);
    writeFileSync(join(dir, 'x-limit.json'), 'x');
    await expect(w.run()).rejects.toThrow('--limit-usd');
  });

  test('reading a post again on the same day is counted once, the next day again', async () => {
    const w = world();
    w.fake.posts.push(xPost(T('2026-06-15T10:00:00Z'), OWNER, 'One'), xPost(T('2026-06-15T10:00:00Z'), ALICE, 'Hi @olive_example'));
    await w.run();
    expect(w.usage().report().collect).toMatchObject({ posts: 2, users: 2 });
    w.clock.now += HOUR;
    await w.run();
    expect(w.usage().report().collect).toMatchObject({ posts: 2, users: 2 });
    w.clock.now += DAY;
    await w.run();
    expect(w.usage().report().collect.posts).toBe(4);
  });

  test('far more new posts in a day than any account gets stops until tomorrow', async () => {
    const w = world();
    w.limits.dayPosts = 300;
    w.fake.posts.push(...many(600, T('2026-06-15T11:00:00Z'), 2 * HOUR, OWNER, 'Post'));
    expect((await w.run()).stopped).toMatchObject({ reason: 'run_limit', retryAt: T('2026-06-16T00:00:00Z') });
    w.clock.now = T('2026-06-16T00:01:00Z');
    w.limits.dayPosts = 5000;
    expect((await w.run()).stopped).toBeNull();
  });

  test('X giving the same page again and again stops the run', async () => {
    const w = world({ answer: path => (path.endsWith('/tweets') && path !== '/2/tweets' ? Response.json({ data: [], meta: { next_token: 'again' } }) : undefined) });
    expect((await w.run()).stopped).toMatchObject({ reason: 'failing', message: expect.stringContaining('same page') });
    expect(w.fake.calls.length).toBeLessThan(5);
  });

  const refusals: Array<[string, () => Response, string]> = [
    ['a wrong key', () => xProblem('about:blank', 401), 'signed_out'],
    ['used up credit', () => xProblem('credits-depleted', 402), 'rate_limited'],
    ['the limit set at X', () => xProblem('spend-cap-reached', 403), 'rate_limited'],
    ['a missing permission', () => xProblem('client-forbidden', 403), 'permission_missing'],
    ['a used up quota', () => xProblem('usage-capped', 429, { 'x-rate-limit-reset': String(T('2026-06-20T00:00:00Z') / 1000) }), 'rate_limited'],
    ['too many requests', () => xProblem('rate-limit', 429, { 'x-rate-limit-reset': String(T('2026-06-15T12:10:00Z') / 1000) }), 'rate_limited'],
  ];
  for (const [name, answer, reason] of refusals) test(`${name} ends the run, changes nothing, and names no key`, async () => {
    const w = world();
    w.fake.posts.push(xPost(T('2026-06-15T10:00:00Z'), OWNER, 'One'));
    await w.run();
    const before = w.pages();
    w.fake.answer = path => (path.startsWith('/2/users/100/') ? answer() : undefined);
    w.clock.now += HOUR;
    const result = await w.run();
    expect(result.stopped?.reason).toBe(reason as 'signed_out');
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain('max_results');
    expect(w.pages()).toEqual(before);
    w.fake.answer = undefined;
    expect((await w.run()).stopped).toBeNull();
  });

  test('an account that is gone or protected changes nothing', async () => {
    const w = world();
    w.fake.posts.push(xPost(T('2026-06-15T10:00:00Z'), OWNER, 'One'));
    await w.run();
    w.fake.users[OWNER]!.protected = true;
    expect((await w.run()).stopped).toMatchObject({ reason: 'permission_missing' });
    delete w.fake.users[OWNER];
    w.fake.posts = [];
    expect((await w.run()).stopped).toMatchObject({ reason: 'permission_missing' });
    expect(Object.keys(w.pages())).toEqual(['posts/2026-06-15']);
  });

  test('the count holds numbers only', async () => {
    const w = world();
    w.fake.posts.push(xPost(T('2026-06-15T10:00:00Z'), OWNER, 'Private thoughts'));
    await w.run();
    const text = readFileSync(join(dir, 'usage.json'), 'utf8');
    expect(text).not.toMatch(/olive|Private|synthetic/);
  });
});
