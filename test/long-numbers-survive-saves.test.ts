/**
 * The ID of a post has 19 digits, and JavaScript keeps about 16. A page's long number comes back digit for digit from reading, tagging, saving,
 * syncing and its file, and a page that nobody changed isn't saved again.
 *
 * PGLite, and Postgres when DATABASE_URL is set (test/e2e/long-numbers-survive-saves-postgres.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { parseDataFrontmatter } from '../src/core/data-frontmatter.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { readJson, withDigitsOf } from '../src/core/exact-json.ts';
import { operations } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withFileDigits } from '../src/core/persistence/kept-frontmatter.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const POST = '1234567890123456789';
const THREAD = '-98765432109876543210';

test('only a whole number that JavaScript would change is read as text', () => {
  expect(readJson(`{"a": ${POST}, "b": [${THREAD}, {"c": 12345678901234567000}]}`)).toEqual({ a: POST, b: [THREAD, { c: 12345678901234567000 }] });
  expect(readJson('[9007199254740991, 9007199254740992, 9007199254740993]')).toEqual([9007199254740991, 9007199254740992, '9007199254740993']);
  // Rounded by an earlier gbrain, or a double as Postgres writes it: these are what JavaScript itself would write.
  for (const text of ['1234567890123456800', '1000000000000000000000', '100000000000000000000000', '-0', '1e30']) expect(readJson(`[${text}]`)).toEqual([Number(text)]);
  // SQL's averages have 20 digits, and code counts with them.
  expect(readJson('{"average": 2.33333333333333333333}')).toEqual({ average: 7 / 3 });
  const said = { quote: `he said "${POST}\\": ${POST}, [${POST}]`, [POST]: null, yes: true };
  expect(readJson(JSON.stringify(said))).toEqual(said);
  expect(parseDataFrontmatter(`---json\n{"post_id": ${POST}}\n---\nText`).data).toEqual({ post_id: POST });
});

test("a file's right digits replace rounded ones, and nothing else", () => {
  const file = (yaml: string) => `---\n${yaml}\n---\n\nText ${POST}.\n`;
  const rounded = String(Number(POST)), near = '1234567890123456788';
  const written = (own: string, page: string) => withFileDigits(own, file(page));
  expect(written(file(`post_id: ${POST}`), `title: 'A: b'\npost_id: ${rounded}\nlikes: 42`)).toBe(file(`title: 'A: b'\npost_id: '${POST}'\nlikes: 42`));
  expect(written(`---json\n{"post_id": ${POST}, "in": {"reply": ${POST}}}\n---\nText`, `post_id: ${rounded}\nin:\n  reply: '${rounded}'`)).toBe(file(`post_id: '${POST}'\nin:\n  reply: '${POST}'`));
  // A list that grew at the front still finds its number; two numbers that round alike stay apart by their place, and are left alone without it.
  expect(written(file(`threads:\n  - ${POST}`), `threads:\n  - 7\n  - ${rounded}`)).toBe(file(`threads:\n  - 7\n  - '${POST}'`));
  expect(written(file(`threads:\n  - ${POST}\n  - ${near}`), `threads:\n  - ${rounded}\n  - ${rounded}`)).toBe(file(`threads:\n  - '${POST}'\n  - '${near}'`));
  expect(written(file(`threads:\n  - ${POST}\n  - ${near}`), `threads:\n  - 1\n  - 2\n  - ${rounded}`)).toBe(file(`threads:\n  - 1\n  - 2\n  - ${rounded}`));
  // Another number, a removed one, and right digits over a rounded file are what the write says.
  for (const [own, page] of [[POST, `post_id: '${near}'`], [POST, 'post_id: 5'], [POST, 'title: A'], [rounded, `post_id: '${POST}'`], ['5', `post_id: ${rounded}`]] as const) expect(written(file(`post_id: ${own}`), page)).toBe(file(page));
});

test('a number that JavaScript keeps whole stays a number, whatever else changes', () => {
  const events = (done: boolean, post: unknown = POST) => ({ post, events: [1735689600000000, 1735689700000000, 1234567890123456800].map(at_us => ({ at_us, done })) });
  const edited = events(true, Number(POST));
  expect(withDigitsOf(events(false), edited)).toEqual(events(true));
  expect(withDigitsOf(events(false), events(true))).toEqual(events(true));
});

test('entries under names of their own keep every digit when another one is added, removed or edited', () => {
  const number = (i: number) => String(89390100001234567801n + BigInt(i));
  for (const owned of [false, true]) {
    const all = Array.from({ length: 40 }, (_, i) => [`phone-${i}`, { iccid: number(i), seen: 'monday', ...(owned ? { owner: `p${i}` } : {}) }] as const);
    const rounded = all.map(([name, phone]) => [name, { ...phone, iccid: Number(phone.iccid) }] as const), file = { title: 'Phones', devices: Object.fromEntries(all) };
    const added = ['phone-40', { iccid: number(40), seen: 'monday' }] as const, seen = <T extends readonly (readonly [string, object])[]>(phones: T) => phones.map(([name, phone], i) => [name, i === 3 ? { ...phone, seen: 'tuesday' } : phone] as const);
    for (const [name, page, saved] of [
      ['added', [...rounded, added], [...all, added]],
      ['removed', rounded.slice(1), all.slice(1)],
      ['edited', seen(rounded), seen(all)],
      ['edited, and another one added', [...seen(rounded), added], [...seen(all), added]],
    ] as const) expect(withDigitsOf<unknown>(file, { title: 'Phones', devices: Object.fromEntries(page) }), `${name}, owned ${owned}`).toEqual({ title: 'Phones', devices: Object.fromEntries(saved) });
    if (owned) expect(withDigitsOf<unknown>({ cards: all.map(([, card]) => card) }, { cards: [...seen(rounded), added].map(([, card]) => card) })).toEqual({ cards: [...seen(all), added].map(([, card]) => card) });
  }
  const [A, B] = [number(0), number(1)], people = { people: { a: { id: A, by: 'x' }, b: { id: B, by: 'y' } } };
  for (const page of [{ people: { a: { id: Number(B), by: 'y' } } }, { people: { a: { id: Number(B), by: 'y' }, b: { id: Number(B), by: 'y' } } }]) expect(withDigitsOf<typeof page>(people, page).people.a).toEqual(page.people.a);
});

test('an edit on a page with many alike numbers is quick', () => {
  const page = (seen: string) => ({ devices: Object.fromEntries(Array.from({ length: 1500 }, (_, i) =>
    [`phone-${i}`, { iccid: String(89390100001234560000n + BigInt(i)), team: `team ${i % 7}`, seen: i ? 'monday' : seen }])) });
  const edited = page('tuesday'), cards = (exact: boolean) => ({ cards: [...Object.values(page('monday').devices).map((card, i) => ({ ...card, iccid: exact ? card.iccid : Number(card.iccid), owner: i })), { iccid: 5 }] });
  const start = performance.now();
  expect(withDigitsOf(page('monday'), edited)).toBe(edited);
  expect(withDigitsOf<unknown>(cards(true), cards(false))).toEqual(cards(true));
  expect(performance.now() - start).toBeLessThan(2000);
});

test('when two numbers of the file fit, a changed list keeps the rounded one', () => {
  const A = POST, B = '1234567890123456788', R = Number(POST), C = '2234567890123456789', near = (digits: string) => String(BigInt(digits) - 1n);
  const both = { posts: [{ id: A, text: 'a', likes: 1 }, { id: B, text: 'b', likes: 2 }] };
  const post = (id: unknown, text: string, likes: number) => ({ likes, text, id });
  for (const [name, file, page, saved] of [
    ['one of two removed', { ids: [A, B] }, { ids: [R] }, { ids: [R] }],
    ['one of three removed', { ids: [A, B, C] }, { ids: [R, Number(C)] }, { ids: [R, C] }],
    ['one added in front of two', { ids: [A, B] }, { ids: [42, R, R] }, { ids: [42, A, B] }],
    ['one added behind two', { ids: [A, B] }, { ids: [R, R, 42] }, { ids: [A, B, 42] }],
    ['the whole second number moved in front', { ids: [A, B] }, { ids: [B, R] }, { ids: [B, R] }],
    ['a number of the file that ends in zeros is one that fits', { ids: [String(R), A] }, { ids: [R] }, { ids: [R] }],
    ['the same number twice in the file', { ids: [A, A] }, { ids: [R] }, { ids: [A] }],
    ['two posts in another order with new likes', both, { posts: [post(R, 'b', 9), post(R, 'a', 8)] }, { posts: [post(R, 'b', 9), post(R, 'a', 8)] }],
    ['two posts in another order', both, { posts: [post(R, 'b', 2), post(R, 'a', 1)] }, { posts: [post(R, 'b', 2), post(R, 'a', 1)] }],
    ['the same posts with their fields in another order', both, { posts: [post(R, 'a', 1), post(R, 'b', 2)] }, { posts: [post(A, 'a', 1), post(B, 'b', 2)] }],
    ['two posts with whole numbers in another order', { posts: [{ id: A, by: C }, { id: B, by: near(C) }] }, { posts: [{ id: B, by: Number(C) }, { id: A, by: Number(C) }] }, { posts: [{ id: B, by: Number(C) }, { id: A, by: Number(C) }] }],
    ['a number in the place of a text', { posts: [{ id: A, n: 1 }, { id: B, n: '1' }] }, { posts: [{ id: R, n: '1' }, { id: R, n: 1 }] }, { posts: [{ id: R, n: '1' }, { id: R, n: 1 }] }],
    ['a mark that moved', { posts: [{ id: A, done: true }, { id: B, done: false }] }, { posts: [{ id: R, done: false }, { id: R, done: true }] }, { posts: [{ id: R, done: false }, { id: R, done: true }] }],
    ['a number of 16 digits that JavaScript keeps', { at: 1700000000000000, all: [1700000000000000, 1] }, { at: 1700000000000000, all: [1700000000000000] }, { at: 1700000000000000, all: [1700000000000000] }],
    ['one of two posts removed, or the other one after an edit', both, { posts: [post(R, 'b', 2)] }, { posts: [post(R, 'b', 2)] }],
    ['a post edited into the words of the other', both, { posts: [post(R, 'a', 1), post(R, 'a', 1)] }, { posts: [post(R, 'a', 1), post(R, 'a', 1)] }],
    ['the same in a list in each', { posts: [{ n: 1, replies: [A] }, { n: 2, replies: [B] }] }, { posts: [{ n: 1, replies: [R] }, { n: 1, replies: [R] }] }, { posts: [{ n: 1, replies: [R] }, { n: 1, replies: [R] }] }],
    ['a third post that changed beside two', { posts: [{ id: A, by: C }, { id: B, by: C }, { id: '42', likes: 1 }] }, { posts: [{ id: R, by: Number(C) }, { id: R, by: Number(C) }, { id: '42', likes: 2 }] }, { posts: [{ id: A, by: C }, { id: B, by: C }, { id: '42', likes: 2 }] }],
    ['new likes of one of two posts', both, { posts: [post(R, 'a', 10), post(R, 'b', 2)] }, { posts: [post(A, 'a', 10), post(B, 'b', 2)] }],
    ['likes and replies of one of two posts', { posts: [{ id: A, likes: 1, replies: 3 }, { id: B, likes: 2, replies: 4 }] }, { posts: [{ id: R, likes: 10, replies: 5 }, { id: R, likes: 2, replies: 4 }] }, { posts: [{ id: A, likes: 10, replies: 5 }, { id: B, likes: 2, replies: 4 }] }],
    ['one of two posts that gets as many likes as the other', { posts: [{ id: A, likes: 1, replies: 3 }, { id: B, likes: 2, replies: 4 }] }, { posts: [{ id: R, likes: 2, replies: 3 }, { id: R, likes: 2, replies: 4 }] }, { posts: [{ id: A, likes: 2, replies: 3 }, { id: B, likes: 2, replies: 4 }] }],
    ['new likes of both posts', both, { posts: [post(R, 'a', 10), post(R, 'b', 20)] }, { posts: [post(R, 'a', 10), post(R, 'b', 20)] }],
    ['a new post behind two', both, { posts: [post(R, 'a', 1), post(R, 'b', 2), post('7', 'c', 3)] }, { posts: [post(A, 'a', 1), post(B, 'b', 2), post('7', 'c', 3)] }],
    ['new likes of one of two posts and a reply behind them', both, { posts: [post(R, 'a', 10), post(R, 'b', 2), post('7', 'c', 3)] }, { posts: [post(A, 'a', 10), post(B, 'b', 2), post('7', 'c', 3)] }],
    ['new likes of one of two posts and of a third', { posts: [...both.posts, { id: C, text: 'c', likes: 5 }] }, { posts: [post(R, 'a', 1), post(R, 'b', 20), post(Number(C), 'c', 6)] }, { posts: [post(A, 'a', 1), post(B, 'b', 20), post(C, 'c', 6)] }],
    ['the next number of a row', { ids: [A, B] }, { ids: [R, R, near(B)] }, { ids: [A, B, near(B)] }],
    ['the next number of a row in the place of one', { ids: [A, B] }, { ids: [R, near(B)] }, { ids: [R, near(B)] }],
    ['the next post with the same words', { cards: [{ id: A, state: 'new' }, { id: B, state: 'new' }] }, { cards: [{ id: near(B), state: 'new' }, { id: R, state: 'new' }, { id: R, state: 'new' }] }, { cards: [{ id: near(B), state: 'new' }, { id: A, state: 'new' }, { id: B, state: 'new' }] }],
    ['likes that changed places, and a new post', both, { posts: [post('7', 'c', 3), { id: R, likes: 2 }, { id: R, likes: 1 }] }, { posts: [post('7', 'c', 3), { id: R, likes: 2 }, { id: R, likes: 1 }] }],
    ['one of two taken out and a new one put behind', { ids: [A, B] }, { ids: [R, C] }, { ids: [R, C] }],
    ['a post that got done and went to the end', { posts: [{ id: A, done: false }, { id: B, done: false }] }, { posts: [{ id: R, done: false }, { id: R, done: true }] }, { posts: [{ id: R, done: false }, { id: R, done: true }] }],
    ['a post that got done and went behind another done one', { posts: [{ id: A, done: false }, { id: B, done: true }] }, { posts: [{ id: R, done: true }, { id: R, done: true }] }, { posts: [{ id: R, done: true }, { id: R, done: true }] }],
    ['an item between two alike ones that moved', { ids: [A, 5, B] }, { ids: [5, R, R] }, { ids: [5, R, R] }],
    ['one edit deep in a list of lists', { days: [{ day: 1, posts: both.posts }, { day: 2, posts: [{ id: C, likes: 1 }] }] }, { days: [{ day: 1, posts: [post(R, 'a', 1), post(R, 'b', 3)] }, { day: 2, posts: [{ id: Number(C), likes: 1 }] }] }, { days: [{ day: 1, posts: [post(A, 'a', 1), post(B, 'b', 3)] }, { day: 2, posts: [{ id: C, likes: 1 }] }] }],
    ['a changed post whose number nobody shares', { posts: [{ id: A, likes: 1 }, { id: C, likes: 2 }] }, { posts: [{ id: 7 }, { id: R, likes: 5 }, { id: Number(C), likes: 6 }] }, { posts: [{ id: 7 }, { id: A, likes: 5 }, { id: C, likes: 6 }] }],
    ['lists in two changed posts', { posts: [{ n: 1, replies: [A] }, { n: 2, replies: [B] }] }, { posts: [{ n: 3, replies: [R] }] }, { posts: [{ n: 3, replies: [R] }] }],
    ['a post that went to another list', { open: [post(A, 'a', 1)], done: [post(B, 'b', 2)] }, { open: [], done: [post(R, 'b', 2), post(R, 'a', 1)] }, { open: [], done: [post(B, 'b', 2), post(R, 'a', 1)] }],
    ['another post in the same field', { pinned: { id: A, text: 'a' }, ...{ posts: [post(B, 'b', 2)] } }, { pinned: { id: R, text: 'b' }, posts: [post(R, 'b', 2)] }, { pinned: { id: R, text: 'b' }, posts: [post(B, 'b', 2)] }],
    ['the number of a field put in a list', { featured: A, posts: [B] }, { featured: null, posts: [R, R] }, { featured: null, posts: [R, R] }],
    ['a post copied from another day', { days: [{ day: 1, posts: [post(A, 'a', 1)] }, { day: 2, posts: [post(B, 'b', 2)] }] }, { days: [{ day: 1, posts: [post(R, 'b', 2)] }, { day: 2, posts: [post(R, 'b', 2)] }] }, { days: [{ day: 1, posts: [post(R, 'b', 2)] }, { day: 2, posts: [post(R, 'b', 2)] }] }],
    ['a post in the place of another, with its whole number', { posts: [{ id: A, by: C, text: 'a' }, { id: B, by: near(C), text: 'b' }] }, { posts: [{ id: B, by: Number(C), text: 'b edited' }, { id: R, by: Number(C), text: 'b' }] }, { posts: [{ id: B, by: Number(C), text: 'b edited' }, { id: R, by: Number(C), text: 'b' }] }],
    ['another post in the place of one', { posts: [{ id: C, by: A, text: 'a' }, { id: '2222222222222222222', by: B, text: 'b' }] }, { posts: [{ id: '3333333333333333333', by: R, text: 'c' }, { id: '2222222222222222222', by: R, text: 'b' }] }, { posts: [{ id: '3333333333333333333', by: R, text: 'c' }, { id: '2222222222222222222', by: R, text: 'b' }] }],
    ['a copied post whose 22-digit number is whole in the file', { posts: [{ id: A, tx: '1111111111111111111111' }, { id: B, tx: '2222222222222222222222' }] }, { posts: [{ id: R, tx: 2222222222222222222222 }, { id: R, tx: 2222222222222222222222 }] }, { posts: [{ id: R, tx: '2222222222222222222222' }, { id: R, tx: '2222222222222222222222' }] }],
    ['a field beside a changed list', { featured: A, ids: [B] }, { featured: R, ids: [R, 42] }, { featured: A, ids: [B, 42] }],
    ['another number in the same field', { post_id: A }, { post_id: 5 }, { post_id: 5 }],
    ['a 1 beside a code padded with zeros', { material: '000000000000000001', stock: 5, lines: [{ qty: 2 }] }, { material: '000000000000000001', stock: 1, priority: 1, lines: [{ qty: 2 }, { qty: 1 }] }, { material: '000000000000000001', stock: 1, priority: 1, lines: [{ qty: 2 }, { qty: 1 }] }],
    ['a rounded number that the file has rounded too', { post_id: String(R), ids: [String(R), 7] }, { post_id: R, ids: [R, 7] }, { post_id: String(R), ids: [String(R), 7] }],
  ] as const) expect(withDigitsOf(file, page) as unknown, name).toEqual(saved);
});

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { encoding: 'utf8' }).trim();

for (const backend of testBackends()) {
  describe(`a page's long numbers (${backend})`, () => {
    let engine: BrainEngine, close: () => Promise<void>, home: string, checkout: string;

    beforeAll(async () => {
      home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-long-numbers-')));
      checkout = join(home, 'checkout');
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      mkdirSync(join(checkout, 'posts'), { recursive: true });
      for (const name of ['one', 'two', 'three']) writeFileSync(join(checkout, `posts/${name}.md`), `---\ntitle: Post ${name}\ntype: note\npost_id: ${POST}\nthreads:\n  - ${THREAD}\nlikes: 42\n---\n\nA post, ${name}.\n`);
      git(checkout, 'init', '-q');
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '-qm', 'posts');
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('posts', 'posts', $1)`, [checkout]);
      await sync();
      // Postgres writes a source's files only through its owner.
      await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, 'posts', checkout));
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    }, 120_000);
    afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); rmSync(home, { recursive: true, force: true }); });

    const sync = (more: Record<string, unknown> = {}) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      performSync(engine, { repoPath: checkout, sourceId: 'posts', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...more } as never));
    const call = (name: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, () => operations.find(op => op.name === name)!.handler(
      { engine, config: { engine: backend, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'posts' } as never, params)) as Promise<any>;
    /** What another program, or an earlier gbrain, wrote into the database: numbers. */
    const store = (fields: string, slug = '%') => engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL session_replication_role = replica');
      await tx.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '${fields}'::jsonb WHERE source_id = 'posts' AND slug LIKE $1`, [slug]);
    });
    const asNumbers = (post = POST, thread = THREAD) => store(`{"post_id": ${post}, "threads": [${thread}], "likes": 42}`);
    const inFile = (name: string) => parseDataFrontmatter(readFileSync(join(checkout, `posts/${name}.md`), 'utf8')).data;
    const stored = async (slug: string) => (await engine.executeRaw<{ post: string; threads: string; likes: string }>(
      `SELECT frontmatter->>'post_id' AS post, frontmatter->'threads'->>0 AS threads, frontmatter->>'likes' AS likes FROM pages WHERE source_id = 'posts' AND slug = $1`, [slug]))[0];
    const exact = { post: POST, threads: THREAD, likes: '42' };
    const state = () => engine.executeRaw(`SELECT slug, content_hash, knowledge_revision::text AS revision, updated_at::text AS updated, (SELECT count(*)::int FROM page_versions v WHERE v.page_id = p.id) AS versions
      FROM pages p WHERE source_id = 'posts' ORDER BY slug`);

    test('a sync of files that nobody changed saves no page and writes no commit', async () => {
      await asNumbers();
      const before = await state();
      expect(before).toHaveLength(3);
      const head = git(checkout, 'rev-parse', 'HEAD');
      await sync();
      await sync({ full: true });
      expect(await state()).toEqual(before);
      expect(await stored('posts/one')).toEqual(exact);
      expect([git(checkout, 'rev-parse', 'HEAD'), git(checkout, 'status', '--porcelain')]).toEqual([head, '']);
    });

    test('reading, a tag and a save keep every digit', async () => {
      await asNumbers();
      expect((await call('get_page', { slug: 'posts/one' })).frontmatter).toMatchObject({ post_id: POST, threads: [THREAD], likes: 42 });
      await call('add_tag', { slug: 'posts/one', tag: 'kept' });
      expect(await stored('posts/one')).toEqual(exact);

      await save('two');
      expect(await stored('posts/two')).toEqual(exact);
      expect(inFile('two')).toMatchObject({ post_id: POST, threads: [THREAD], likes: 42 });
    });

    const save = async (name: string) => {
      const { content, revision } = await call('get_page', { slug: `posts/${name}`, include_content: true });
      await call('put_page', { slug: `posts/${name}`, content: `${content}\nOne more line.\n`, expected_revision: revision });
    };

    test('a page whose number is rounded in its file too takes a tag and a save', async () => {
      const whole = String(Number(POST)), path = join(checkout, 'posts/whole.md');
      writeFileSync(path, `---\ntitle: Post whole\ntype: note\npost_id: ${whole}\nthreads:\n  - "${whole}"\nlikes: 42\n---\n\nA post, whole.\n`);
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '-qm', 'whole');
      await sync();
      await store(`{"post_id": ${whole}, "threads": [${whole}]}`, 'posts/whole');
      await call('add_tag', { slug: 'posts/whole', tag: 'kept' });
      await store(`{"post_id": ${whole}, "threads": [${whole}]}`, 'posts/whole');
      await save('whole');
      expect(inFile('whole')).toMatchObject({ post_id: whole, threads: [whole], likes: 42 });
      expect(readFileSync(path, 'utf8')).toContain('One more line.');
      rmSync(path);
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '-qm', 'without it');
      await sync();
    });

    test('a number an earlier gbrain rounded in the database never replaces the right one in the file', async () => {
      await asNumbers(String(Number(POST)), String(Number(THREAD)));
      await call('add_tag', { slug: 'posts/one', tag: 'rounded' });
      await save('two');
      await sync({ full: true });
      for (const name of ['one', 'two', 'three']) expect(inFile(name)).toMatchObject({ post_id: POST, threads: [THREAD], likes: 42 });
      expect(readFileSync(join(checkout, 'posts/two.md'), 'utf8')).toContain('One more line.\n\nOne more line.');
    });

    test('a save that takes one of two alike numbers out of a list never writes the number that went', async () => {
      const near = '1234567890123456788', path = join(checkout, 'posts/two.md');
      const { content } = await call('get_page', { slug: 'posts/two', include_content: true });
      await call('put_page', { slug: 'posts/two', content: content.replace(/threads:\n(?:\s+- .*\n)+/, `threads:\n  - '${POST}'\n  - '${near}'\n`), force: true });
      expect(inFile('two').threads).toEqual([POST, near]);
      await store(`{"threads": [${Number(POST)}, ${Number(near)}]}`, 'posts/two');
      const page = await call('get_page', { slug: 'posts/two', include_content: true });
      const list = /threads:\n((?:\s+- .*\n)+)/.exec(page.content)![1]!;
      await call('put_page', { slug: 'posts/two', content: page.content.replace(list, list.split(/(?<=\n)/).slice(1).join('')), expected_revision: page.revision });
      expect((inFile('two').threads as unknown[]).map(String)).toEqual([String(Number(POST))]);
      expect(readFileSync(path, 'utf8')).toContain(`post_id: ${POST}`);
    });

    test('a changed file and an earlier version keep every digit', async () => {
      await asNumbers();
      const path = join(checkout, 'posts/three.md');
      writeFileSync(path, readFileSync(path, 'utf8').replace('A post, three.', 'A post, changed.'));
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '-qm', 'changed');
      await sync();
      expect(await stored('posts/three')).toEqual(exact);
      const versions = await call('get_versions', { slug: 'posts/three' });
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) expect(version.frontmatter).toMatchObject({ post_id: POST, threads: [THREAD] });
    });

    test('a filter finds the number with these digits, saved as number or as text', async () => {
      const found = async (where: Record<string, unknown>) => (await call('list_pages', { where }) as Array<{ slug: string }>).map(page => page.slug).sort();
      const all = ['posts/one', 'posts/three', 'posts/two'];
      await asNumbers();
      expect(await found({ post_id: POST })).toEqual(all);
      expect(await found({ threads: THREAD })).toEqual(all);
      expect(await found({ post_id: '1234567890123456788' })).toEqual([]);
      await store(`{"post_id": "${POST}"}`, 'posts/one');
      expect(await found({ post_id: POST })).toEqual(all);
    });
  });
}
