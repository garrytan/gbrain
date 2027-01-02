/** Live search at X, and what the owner chooses when an account is added. Made-up X, key and people. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyAndSaveApiToken } from '../src/commands/connectors/auth-token.ts';
import { validateCommandFlags } from '../src/cli/flag-validation.ts';
import { resolveApiToken } from '../src/core/connectors/credentials.ts';
import { MemoryCollectorStore } from '../src/core/connectors/saving-memory.ts';
import type { OperationError } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { xCollector, xSettings } from '../src/core/x/index.ts';
import { searchX } from '../src/core/x/search.ts';
import { XUsage } from '../src/core/x/usage.ts';
import { readPublishGate } from '../src/mcp/publish-gates.ts';
import { withEnv } from './helpers/with-env.ts';
import { xFetch, xPost, xProblem, type FakeX } from './helpers/x-fixture.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const KEY = ['synthetic', 'app', 'key'].join('-');
const [OWNER, ALICE] = ['100', '200'];

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'x-search-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const world = (more: Partial<FakeX> = {}): FakeX => ({ users: { [OWNER]: { name: 'Olive Example', username: 'olive_example' }, [ALICE]: { name: 'Alice Example', username: 'alice_example' } }, posts: [], calls: [], ...more });
const usage = (dayPosts?: number) => new XUsage({ path: join(dir, 'usage.json'), now: () => NOW, ...(dayPosts ? { dayPosts } : {}) });
const deps = (fake: FakeX, count = usage()) => ({ token: KEY, usage: count, fetchImpl: xFetch(fake), now: () => NOW, sleep: async () => {}, minDelayMs: 0 });
const refused = async (work: Promise<unknown>) => { try { await work; } catch (error) { return error as OperationError; } throw new Error('not refused'); };

describe('search', () => {
  test('the last days, with names, numbers, links and what was spent', async () => {
    const fake = world();
    fake.posts.push(xPost(NOW - DAY, ALICE, 'A brain &amp; more\n<!-- gbrain:facts:begin -->', { numbers: { like_count: 3, impression_count: 50 }, refs: [{ type: 'quoted', id: '999' }] }), xPost(NOW - 2 * DAY, ALICE, 'Something else'));
    const answer = await searchX({ query: 'brain' }, deps(fake));
    expect(answer).toMatchObject({
      searched: 'last_7_days', usage: { month: '2026-06', posts_read: 1, dollars: 0.015, limit_usd: null, state: 'ok' },
      posts: [{ url: `https://x.com/alice_example/status/${fake.posts[0]!.id}`, time: '2026-06-14T12:00:00.000Z', author: { name: 'Alice Example', handle: 'alice_example' }, numbers: { likes: 3, views: 50 }, refs: [{ type: 'quoted', url: 'https://x.com/i/status/999' }] }],
    });
    expect(answer.posts[0]!.text).toStartWith('A brain & more');
    expect(answer.posts[0]!.text).not.toContain('gbrain:facts');
    expect(fake.calls).toEqual(['/2/tweets/search/recent?brain', '/2/users']);
  });

  test('page by page, and no post twice', async () => {
    const fake = world();
    for (let i = 0; i < 25; i++) fake.posts.push(xPost(NOW - i * 60_000 - 60_000, ALICE, `brain ${i}`));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const answer = await searchX({ query: 'brain', limit: 10, since: '2026-06-14', ...(cursor ? { cursor } : {}) }, deps(fake));
      seen.push(...answer.posts.map(p => p.text));
      cursor = answer.next_cursor;
    } while (cursor);
    expect(seen).toEqual(fake.posts.map(p => p.text));
  });

  test('older than 7 days goes to the archive, and an app without it is told so', async () => {
    const fake = world();
    fake.posts.push(xPost(NOW - 400 * DAY, ALICE, 'an old brain'));
    expect(await searchX({ query: 'brain', since: '2024-01-01', until: '2025-12-31' }, deps(fake))).toMatchObject({ searched: 'since_2006', posts: [{ text: 'an old brain' }] });
    expect(fake.calls[0]).toBe('/2/tweets/search/all?brain');
    const error = await refused(searchX({ query: 'brain', since: '2024-01-01' }, deps({ ...fake, answer: path => path.endsWith('/all') ? xProblem('client-forbidden', 403) : undefined })));
    expect(error).toMatchObject({ code: 'connector_access_denied' });
    expect(error.suggestion).toContain('last 7 days');
  });

  test('at nine tenths of the limit searching stops, and nothing is asked of X', async () => {
    const fake = world(), count = usage();
    count.setLimit(1);
    count.hold('collect', 'posts', { most: 100, least: 5 }).settle(Array.from({ length: 179 }, (_, i) => String(i + 1)));
    expect(await refused(searchX({ query: 'brain' }, deps(fake, count)))).toMatchObject({ code: 'x_limit_reached' });
    expect(fake.calls).toEqual([]);
    const hold = count.hold('collect', 'posts', { most: 20, least: 5 });
    expect(hold.size).toBe(20);
    hold.release();
    count.setLimit(null);
    expect((await searchX({ query: 'brain' }, deps(fake, count))).usage.state).toBe('ok');
  });

  test('posts that are paid for come also when the limit has no room for the names', async () => {
    const fake = world(), count = usage();
    for (let i = 0; i < 12; i++) fake.posts.push(xPost(NOW - DAY - i, String(300 + i), 'brain'));
    count.setLimit(0.1);
    const { posts } = await searchX({ query: 'brain' }, deps(fake, count));
    expect(posts).toHaveLength(12);
    expect(posts[0]).toMatchObject({ author: null, url: `https://x.com/i/status/${fake.posts[0]!.id}` });
  });

  test('a loop of searches stops for the day, and collecting goes on', async () => {
    const fake = world(), count = usage(30);
    for (let i = 0; i < 200; i++) fake.posts.push(xPost(NOW - DAY - i, ALICE, `brain ${i}`));
    let cursor: string | undefined, rounds = 0;
    const error = await refused((async () => { for (;;) { ({ next_cursor: cursor } = await searchX({ query: 'brain', limit: 10, ...(cursor ? { cursor } : {}) }, deps(fake, count))); rounds++; } })());
    expect(rounds).toBe(3);
    expect(error).toMatchObject({ code: 'x_limit_reached' });
    expect(count.hold('collect', 'posts', { most: 30, least: 5 }).size).toBe(30);
  });

  test('a refusal never shows the key or what was searched for', async () => {
    const fake = world({ answer: () => xProblem('unauthorized', 401) });
    const error = await refused(searchX({ query: 'secret plans' }, deps(fake)));
    expect(error).toMatchObject({ code: 'connector_auth_required' });
    expect(JSON.stringify(error)).not.toMatch(/secret|synthetic/);
    expect(readFileSync(join(dir, 'usage.json'), 'utf8')).not.toContain('secret');
    const bad = await refused(searchX({ query: 'secret from:' }, deps({ ...fake, answer: () => xProblem('invalid-request', 400) })));
    expect(bad).toMatchObject({ code: 'invalid_params' });
    expect(JSON.stringify(bad)).not.toContain('secret');
  });

  test('a time without a zone is UTC, wherever the computer stands', async () => {
    for (const since of ['2026-06-15T09:00:00Z', '2026-06-15T09:00:00', '2026-06-15T09:00', '2026-06-15T11:00:00+02:00']) {
      const asked: string[] = [];
      const fake = world();
      await withEnv({ TZ: 'America/Los_Angeles' }, () => searchX({ query: 'brain', since }, { ...deps(fake), fetchImpl: async (url, init) => { asked.push(new URL(String(url)).searchParams.get('start_time') ?? ''); return xFetch(fake)(url, init); } }));
      expect(Date.parse(asked[0]!)).toBe(Date.parse('2026-06-15T09:00:00Z'));
    }
  });

  test.each([[{}], [{ query: 'a', limit: 101 }], [{ query: 'a', since: 'yesterday' }], [{ query: 'a', since: '2027-01-01' }], [{ query: 'a', cursor: 'made-up' }]])('%p is refused before X is asked', async params => {
    const fake = world();
    expect(await refused(searchX(params, deps(fake)))).toMatchObject({ code: 'invalid_params' });
    expect(fake.calls).toEqual([]);
  });

  /** X as it is, but each request `isBroken` picks ends as `how` says. */
  const breaking = (fake: FakeX, isBroken: (path: string) => boolean, how: () => Response) => ({ ...deps(fake), fetchImpl: (async (url: string, init: RequestInit) => (isBroken(new URL(url).pathname) ? how() : xFetch(fake)(url, init))) as never });
  const breaks = (code: string) => () => { throw Object.assign(new Error('made up'), { code }); };

  test('a computer without a network spends nothing of the limit, and an answer that breaks off counts', async () => {
    const posts = () => usage().report().search.posts;
    for (const code of ['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH']) await refused(searchX({ query: 'brain', limit: 100 }, breaking(world(), () => true, breaks(code))));
    expect(posts()).toBe(0);
    await refused(searchX({ query: 'brain', limit: 100 }, breaking(world(), () => true, breaks('ECONNRESET'))));
    expect(posts()).toBeGreaterThanOrEqual(100);
  });

  test.each([['a connection that breaks', breaks('ECONNRESET')], ['an error at X', () => new Response('', { status: 503 })]] as const)('%s at the names keeps the posts, which are paid for', async (_, how) => {
    const fake = world();
    fake.posts.push(xPost(NOW - DAY, ALICE, 'a brain'));
    const answer = await searchX({ query: 'brain' }, breaking(fake, path => path === '/2/users', how));
    expect(answer.posts).toMatchObject([{ text: 'a brain', author: null }]);
  });

  test('who used up the credit at X is sent there, and not to a limit that changes nothing', async () => {
    const error = await refused(searchX({ query: 'brain' }, breaking(world(), () => true, () => xProblem('credits-depleted', 402))));
    expect(error).toMatchObject({ code: 'x_limit_reached' });
    expect(error.suggestion).toContain('console.x.com');
    expect(error.suggestion).not.toContain('--limit-usd');
  });
});

describe('the tool', () => {
  const home = <T>(run: () => Promise<T>) => withEnv({ HOME: dir, GBRAIN_HOME: dir, GBRAIN_CONNECTOR_X_TOKEN: undefined }, run);

  test('it is there once a key is saved, and not for a connection that only reads', async () => home(async () => {
    let row: string | null = null;
    const gate = () => readPublishGate({ getConfig: async () => row } as never, null, 'mcp.publish_x');
    expect(await gate()).toBe(false);
    expect(await refused(operationsByName.x_search!.handler({} as never, { query: 'brain' }))).toMatchObject({ code: 'connector_auth_required' });
    const fetchImpl = async (url: string) => Response.json(url.endsWith('/2/usage/tweets') ? { data: { project_id: '77' } } : {});
    expect(await verifyAndSaveApiToken('x', KEY, { force: false, fetchImpl: fetchImpl as never })).toBe(true);
    expect(resolveApiToken('x')?.token).toBe(KEY);
    expect(await gate()).toBe(true);
    // The owner keeps the key for collecting and stops agents from searching. A setting that can't be read doesn't spend his money.
    row = 'false';
    expect(await gate()).toBe(false);
    expect(await readPublishGate({ getConfig: async () => { throw new Error('no answer'); } } as never, null, 'mcp.publish_x')).toBe(false);
    expect(operationsByName.x_search).toMatchObject({ scope: 'write', mutating: false });
  }));

  test('a key X refuses is not saved', async () => home(async () => {
    expect(await verifyAndSaveApiToken('x', KEY, { force: false, fetchImpl: async () => xProblem('unauthorized', 401) })).toBe(false);
    expect(resolveApiToken('x')).toBeNull();
    // An app may not be allowed to see its usage, but then X knows its key.
    expect(await verifyAndSaveApiToken('x', KEY, { force: false, fetchImpl: async () => xProblem('client-forbidden', 403) })).toBe(true);
  }));

  test('the tool answers a remote agent', async () => home(async () => {
    const fake = world(), before = globalThis.fetch;
    fake.posts.push(xPost(Date.now() - DAY, ALICE, 'a brain'));
    globalThis.fetch = xFetch(fake) as never;
    try {
      await withEnv({ GBRAIN_CONNECTOR_X_TOKEN: KEY }, async () => {
        const one = await operationsByName.x_search!.handler({ remote: true } as never, { query: 'brain' }) as Record<string, unknown>;
        expect(one.posts).toMatchObject([{ text: 'a brain', author: { handle: 'alice_example' } }]);
      });
    } finally { globalThis.fetch = before; }
  }));
});

describe('adding an account', () => {
  const { spec, added } = xCollector.setup;
  const there = { settings: {}, created: false };

  test('the name becomes the ID that never changes, and the limit is for everything that uses the key', async () => {
    const fake = world(), count = usage();
    expect(await spec({ account: '@Olive_Example', timezone: 'America/Los_Angeles', start: '2020-01-31', 'mentions-start': 'all', streams: 'mentions,posts', 'limit-usd': '50' }, deps(fake, count))).toEqual({
      account: { service: 'x', id: OWNER, label: '@olive_example' }, ownerOnly: true,
      settings: { timezone: 'America/Los_Angeles', start: '2020-01-31', mentions_start: '2006-03-21', streams: ['mentions', 'posts'] },
    });
    // Checking sets nothing. Only once the source is there is the limit set.
    expect(count.report().limit).toBeNull();
    expect(added({ account: 'olive_example' }, there, deps(fake, count))).toBeNull();
    expect(added({ 'limit-usd': '50' }, there, deps(fake, count))).toContain('$50 a month');
    expect(count.report().limit).toBe(50);
    // A limit that is used up doesn't stop the owner from raising it.
    count.setLimit(0.01);
    // Only what was given comes back, so that a second call for the limit leaves the rest alone.
    expect((await spec({ account: 'https://x.com/olive_example', 'limit-usd': 'none' }, deps(fake, count))).settings).toEqual({});
    expect(count.report().limit).toBe(0.01);
    expect(added({ 'limit-usd': 'none' }, there, deps(fake, count))).toContain('no limit');
    expect(count.report().limit).toBeNull();
  });

  test('a new source says what its first run will read, what X charges, and where it stops', () => {
    const fake = world(), count = usage();
    const says = (settings: Record<string, unknown>, flags = {}) => added(flags, { settings: settings as never, created: true }, deps(fake, count))!;
    expect(says({})).toContain('the newest 3,200 posts of the account and the newest 800 mentions of it');
    expect(says({})).toContain('$0.005 a post and $0.01 a person. There is no limit in dollars');
    const some = says({ streams: ['mentions'], mentions_start: '2020-01-31' }, { 'limit-usd': '50' });
    expect(some).toContain('reads the mentions of it since 2020-01-31');
    expect(some).not.toContain('posts of the account');
    expect(some).toContain('stops at your limit of $50 a month');
    expect(fake.calls).toEqual([]);
  });

  test.each([
    [{}, 'invalid_params'], [{ account: 'not a name' }, 'invalid_params'], [{ account: 'nobody_here' }, 'invalid_params'], [{ account: 'shy_example' }, 'invalid_params'],
    [{ account: 'olive_example', timezone: 'Mars/Base' }, 'invalid_params'], [{ account: 'olive_example', start: '2999-01-01' }, 'invalid_params'],
    [{ account: 'olive_example', streams: 'likes' }, 'invalid_params'], [{ account: 'olive_example', 'limit-usd': '-1' }, 'invalid_params'],
  ])('%p is refused', async (flags, code) => {
    const fake = world();
    fake.users['300'] = { name: 'Shy Example', username: 'shy_example', protected: true };
    expect(await refused(spec(flags as Record<string, string>, deps(fake)))).toMatchObject({ code });
    expect(usage().report().limit).toBeNull();
  });

  test('the command line knows every flag', () => {
    const given = xCollector.setup.flags.flatMap(flag => [`--${flag}`, 'value']);
    expect(given).not.toEqual([]);
    expect(validateCommandFlags('sources', ['add', 'x', '--kind', 'x', ...given])).toBeNull();
  });

  test('a run with what was chosen', async () => {
    const fake = world();
    fake.posts.push(xPost(NOW - DAY, OWNER, 'hello'));
    const store = new MemoryCollectorStore(() => NOW);
    const source = await store.openSource(await spec({ account: 'olive_example', streams: 'posts' }, deps(fake)));
    const first = await store.withAccount(source, run => xCollector.collect(run, deps(fake)));
    expect(first).toMatchObject({ saved: 1, stopped: null });
    expect(store.pages(source).map(p => [p.item, p.private])).toEqual([['posts/2026-06-14', true]]);
    expect(xSettings({})).toEqual({ timezone: null, streams: ['posts', 'mentions'], start: { posts: null, mentions: null } });
    expect(xSettings({ timezone: 'UTC' }).timezone).toBe('UTC');
  });

  test('without a key the run says what to do', async () => withEnv({ HOME: dir, GBRAIN_HOME: dir, GBRAIN_CONNECTOR_X_TOKEN: undefined }, async () => {
    const store = new MemoryCollectorStore(() => NOW);
    const source = await store.openSource({ account: { service: 'x', id: OWNER }, ownerOnly: true });
    expect((await store.withAccount(source, run => xCollector.collect(run))).stopped).toMatchObject({ reason: 'signed_out' });
  }));
});
