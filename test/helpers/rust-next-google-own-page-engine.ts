/**
 * Contacts and somebody's own pages side by side, in a brain that `gbrain engine move` brought to the rust-next engine and back, with a made-up Google
 * on this machine.
 *
 * 1. Protects: what Google says about a contact goes to the contact's own page, with its private mark, or nowhere if that was purged, before or after the
 *    move. The other page stays as somebody wrote it, also where the contact has no other: then it gets one. Of two pages of its own a private
 *    one gets the news. An earlier version could choose another page, and that is put right once.
 * 2. Fails when: a contact's news lands anywhere else, or a page of somebody's own goes with the contact.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The old brain is PGLite, or Postgres with GBRAIN_TEST_COPY_DATABASE_URL.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createEngine } from '../../src/core/engine-factory.ts';
import type { EngineConfig } from '../../src/core/types.ts';
import { emptyDatabase } from './empty-database.ts';
import { contact, madeUpGoogle } from './made-up-google.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!, POSTGRES = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const home = realpathSync(mkdtempSync(join(tmpdir(), 'go-')));
const dir = join(home, 'rust');
const ME = 'olga@example.com';
const { people, server } = madeUpGoogle(ME);
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
const env = { ...rest, HOME: home, GBRAIN_HOME: home, TZ: 'UTC', GBRAIN_SEARCH_ARMS: 'keyword', FAKE_TOKEN: 'made-up', GBRAIN_GOOGLE_API_BASE_URL: `http://127.0.0.1:${server.port}`, GBRAIN_RUST_NEXT_BIN: PROGRAM };
/** What happened to the contact's own page, which was private: nothing with a newer or an older page beside it, or a purge at some time. `Lone` and `Gone` never had one, and Google has `Gone` no longer. `Restored` has an older one too, which is open, and so has `Twice`, whose own was purged after the move. Somebody's page of `Elsewhere` is in another folder and has another title. The page of `Reused` was deleted after the move, and somebody wrote one of that name. Somebody's pages of `COPIED` are copies of the contact's, brought in with `gbrain import`; the contact's own was purged, of one before the move and of the other after it. */
const NAMES = ['Newer', 'Older', 'Before', 'Between', 'After', 'Lone', 'Unmarked', 'Unlinked', 'Restored', 'Twice', 'Elsewhere', 'Reused', 'Copied', 'Copiedlater', 'Gone'], NEW = ['Lone', 'Gone'];
/** Purged by an earlier version, which noted no contact, or that it was another page's. Only the name tells whose it was. */
const OLD = ['Unmarked', 'Unlinked'];
const COPIED = ['Copied', 'Copiedlater'];
const PURGED = ['Before', 'Between', 'After', 'Elsewhere', ...COPIED, ...OLD];
const contacts = (last: string, at: string) => NAMES.slice(0, -1).map((name, i) => contact(`c${i + 1}`, `${name} ${OLD.includes(name) ? 'Example' : last}`, `${name.toLowerCase()}@${at}.example`));
const theirs = (name: string) => `people/${name.toLowerCase()}-example`, mine = (name: string) => `${name === 'Elsewhere' ? 'notes' : 'people'}/${name.toLowerCase()}-sample`;
const RESTORED = 'people/restored-old', TWICE = 'people/twice-old', TWO = { Restored: RESTORED, Twice: TWICE };
const idOf = (name: string) => `c${NAMES.indexOf(name) + 1}`;
/** The one about `Lone` is a copy of a contact's page with words of its own. */
const note = (name: string) => `---\n${name === 'Lone' ? 'aliases: [Lonely]\nemails: [by phone]\n' : ''}type: person\ntitle: ${name === 'Elsewhere' ? 'Somebody' : `${name} Sample`}\ngoogle_contact_id: people/${idOf(name)}\n---\n\nMy own words about ${name}.\n${name === 'Lone' ? '\nContact: by phone. [Source: Google Contacts]\n' : ''}`;

async function gbrain(args: string[], stdin = '') {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, code, all: out + err };
}
const ok = async (args: string[], stdin = '') => { const r = await gbrain(args, stdin); expect(r.code, `gbrain ${args.join(' ')}\n${r.all}`).toBe(0); return r.out; };
const page = (slug: string) => ok(['get', slug, '--source', 'people']);
const over = (slug: string, text: string) => ok(['put', slug, '--source', 'people', '--force'], text);
async function purge(name: string, slug = theirs(name)) {
  const { revision } = JSON.parse(await ok(['get', slug, '--source', 'people', '--json']));
  const { code, all } = await gbrain(['delete', slug, '--source', 'people', '--purge', '--expected-revision', revision]);
  expect([0, 19], all).toContain(code);
}
/** Brings in a copy of the contact's page with words of somebody's own. */
async function copy(name: string) {
  const from = join(home, `copy-${name}`), file = join(from, `${mine(name)}.md`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${(await page(theirs(name))).replaceAll('@first.example', '@first.invalid').trim()}\n\nMy own words about ${name}.\n`);
  await ok(['import', from, '--source', 'people', '--no-embed']);
}
/** Leaves the purges of `OLD` as earlier versions stored them. */
async function asEarlier() {
  const config = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as EngineConfig, engine = await createEngine(config);
  await engine.connect(config);
  try {
    await engine.executeRaw("DELETE FROM page_purges WHERE slug = $1 AND starts_with(content_hash, 'item:')", [theirs('Unmarked')]);
    await engine.executeRaw(`DELETE FROM page_purges WHERE slug = $1 AND starts_with(content_hash, 'item:') AND content_hash <> 'item:' || encode(sha256(convert_to('{"purge":"' || request_id || '"}', 'UTF8')), 'hex')`, [theirs('Unlinked')]);
    expect(await engine.executeRaw("SELECT slug, count(*)::int AS marks FROM page_purges WHERE starts_with(content_hash, 'item:') GROUP BY 1 ORDER BY 1", [])).toEqual([{ slug: theirs('Before'), marks: 2 }, { slug: theirs('Copied'), marks: 2 }, { slug: theirs('Elsewhere'), marks: 2 }, { slug: theirs('Unlinked'), marks: 1 }]);
  } finally { await engine.disconnect(); }
}
const slugs = async () => (await ok(['list', '--source', 'people', '--limit', '50'])).split('\n').map(l => l.split('\t')[0]!).filter(Boolean).sort();
async function sync(last: string, at: string) {
  people.all = contacts(last, at);
  people.changed = people.all;
  await ok(['sync', '--source', 'people', '--no-embed']);
}
/** The pages that say what Google has said since the start. */
async function news(at: string) {
  const all = await Promise.all((await slugs()).map(async slug => [slug, await page(slug)] as const));
  for (const [slug, text] of all) if (slug.endsWith('-sample')) expect([slug, text.includes('My own words'), /@\w+\.example/.test(text)], text).toEqual([slug, true, false]);
  return all.filter(([, text]) => text.includes(`@${at}.example`)).map(([slug]) => slug);
}

describe.skipIf(!PROGRAM)('contacts and somebody\'s own pages', () => {
  beforeAll(async () => {
    if (POSTGRES) await emptyDatabase(POSTGRES);
    await ok(['init', ...(POSTGRES ? ['--url', POSTGRES] : ['--pglite']), '--no-embedding', '--non-interactive']);
    await ok(['sources', 'add', 'people', '--kind', 'google', '--account', ME, '--access', 'env', '--token-env', 'FAKE_TOKEN', '--services', 'contacts']);
    await over(mine('Older'), '---\ntype: person\ntitle: Older Sample\n---\n\nMy own words.\n');
    people.all = Object.keys(TWO).map(name => contact(idOf(name), `${name} Old`, `${name.toLowerCase()}@first.example`));
    await ok(['sync', '--source', 'people', '--no-embed']);
    people.all = contacts('Example', 'first').filter(c => c.resourceName !== `people/${idOf('Lone')}`);
    people.changed = people.all;
    await ok(['sync', '--source', 'people', '--no-embed']);
    for (const slug of Object.values(TWO)) await ok(['restore', slug, '--source', 'people', '--expected-revision', JSON.parse(await ok(['get', slug, '--source', 'people', '--json', '--include-deleted'])).revision]);
    for (const name of COPIED) await copy(name);
    for (const name of NAMES) {
      if (!NEW.includes(name)) await over(theirs(name), (await page(theirs(name))).replace(/^---\n/, '---\nvisibility: private\n'));
      if (!COPIED.includes(name)) await over(mine(name), note(name));
    }
    for (const name of ['Before', 'Copied', 'Elsewhere', ...OLD]) await purge(name);
    await asEarlier();
    await ok(['engine', 'move', '--to', dir, '--leave-out', 'tasks']);
    await purge('Between');
    await ok(['delete', theirs('Reused'), '--source', 'people', '--expected-revision', JSON.parse(await ok(['get', theirs('Reused'), '--source', 'people', '--json'])).revision]);
    await over(theirs('Reused'), note('Reused').replace('---\n', '---\nvisibility: private\n'));
    await ok(['sources', 'add', 'people', '--kind', 'google']);
    for (const name of ['After', 'Copiedlater', 'Twice']) await purge(name);
    // The old brain knew who wrote it, also once it's changed here.
    await over(mine('Lone'), `${await page(mine('Lone'))}\nAdded here.\n`);
  }, 180_000);
  afterAll(async () => { server.stop(true); await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore', stderr: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  const own = [theirs('Lone'), theirs('Newer'), theirs('Older'), theirs('Restored')], left = [...own, RESTORED, TWICE, theirs('Reused'), ...NAMES.map(mine)].sort();
  test('one that goes at Google takes no page of somebody\'s own along', async () => {
    people.changed = [{ resourceName: `people/c${NAMES.length}`, metadata: { deleted: true } }];
    await ok(['sync', '--source', 'people', '--no-embed']);
    expect(await slugs()).toEqual(left.filter(slug => slug !== theirs('Lone')));
  }, 60_000);

  test('its news goes to its own page or nowhere, whatever it is called at Google then', async () => {
    await sync('Example', 'second');
    expect(await news('second')).toEqual(own);
    await sync('Sample', 'third');
    expect(await news('third')).toEqual(own);
    expect(await slugs()).toEqual(left);
    for (const slug of own) expect((await page(slug)).includes('visibility: private')).toBe(slug !== theirs('Lone'));
  }, 120_000);

  test('a page that an earlier version chose is given up once', async () => {
    const items = join(dir, 'google', 'people.items'), settings = join(dir, 'google', 'people.json');
    // One that came after the move, one whose page was purged with no sync since, and one without a line.
    const here = contact('c99', 'Here Example', 'here@here.example');
    // And one that was made here, private, and is purged later.
    const twin = (at: string) => contact('c98', 'Newer Example', `twin@${at}.example`);
    people.all = [here, twin('here')];
    people.changed = people.all;
    await ok(['sync', '--source', 'people', '--no-embed']);
    const made = (await slugs()).find(slug => slug.startsWith(`${theirs('Newer')}-`))!;
    await over(made, (await page(made)).replace(/^---\n/, '---\nvisibility: private\n'));
    const line = (name: string, more: object) => writeFileSync(items, `${JSON.stringify({ k: `c:people/${idOf(name)}`, own: true, ...more })}\n`, { flag: 'a' });
    line('Twice', { slug: theirs('Twice'), revision: 'purged' });
    const wrong = { Newer: mine('Newer'), Before: mine('Before'), Unlinked: mine('Unlinked'), Elsewhere: mine('Elsewhere'), Reused: mine('Reused'), Restored: RESTORED };
    for (const [name, slug] of Object.entries(wrong)) {
      const { revision } = JSON.parse(await ok(['get', slug, '--source', 'people', '--json']));
      line(name, { slug, revision, ...(name === 'Newer' ? { left: true } : {}) });
    }
    writeFileSync(items, readFileSync(items, 'utf8').split('\n').filter(l => !l.includes(`people/${idOf('Older')}"`) && !l.includes('people/c98"')).join('\n'));
    const { own_pages, ...earlier } = JSON.parse(readFileSync(settings, 'utf8'));
    expect(own_pages).toBe(true);
    writeFileSync(settings, JSON.stringify(earlier));
    people.all = [...contacts('Sample', 'late'), twin('here')];
    people.changed = [{ resourceName: here.resourceName, metadata: { deleted: true } }];
    expect(await ok(['sync', '--source', 'people', '--no-embed'])).toContain(`went to ${RESTORED}`);
    expect(await news('late')).toEqual([theirs('Newer'), theirs('Restored')]);
    await purge('Newer', made);
    people.changed = [twin('there')];
    await ok(['sync', '--source', 'people', '--no-embed']);
    expect(await slugs()).toEqual(left);
    await sync('Sample', 'later');
    expect(await news('later')).toEqual(own);
    expect(await slugs()).toEqual(left);
  }, 120_000);

  test('the same without the list of what came from Google', async () => {
    rmSync(join(dir, 'google', 'people.items'));
    await sync('Sample', 'fourth');
    expect(await news('fourth')).toEqual(own);
    expect(await slugs()).toEqual(left);
    // Somebody's page stays when the contact goes, whose own goes with it.
    people.changed = [{ resourceName: `people/${idOf('Lone')}`, metadata: { deleted: true } }];
    await ok(['sync', '--source', 'people', '--no-embed']);
    expect(await slugs()).toEqual(left.filter(slug => slug !== theirs('Lone')));
    // And that gets the news when the contact comes back.
    people.changed = [contact(idOf('Lone'), 'Lone Other', 'lone@again.example')];
    await ok(['sync', '--source', 'people', '--no-embed']);
    expect(await news('again')).toEqual([theirs('Lone')]);
    expect(await slugs()).toEqual(left);
    rmSync(join(dir, 'google', 'people.items'));
    await sync('Sample', 'more');
    expect(await news('more')).toEqual(own);
    expect(await slugs()).toEqual(left);
  }, 120_000);

  test('and after the way back', async () => {
    await over(mine('Lone'), `${await page(mine('Lone'))}\nOne more line of mine.\n`);
    await ok(['engine', 'back']);
    await sync('Third', 'fifth');
    const got = await news('fifth');
    // There the page of `Twice` that is left gets it.
    expect(got.map(slug => slug.split('/')[1]!.split('-')[0])).toEqual(['lone', 'newer', 'older', 'restored', 'reused', 'twice']);
    expect(await page(mine('Lone'))).toContain('One more line of mine.');
    for (const slug of got.filter(slug => !/lone|twice/.test(slug))) expect([slug, slug.endsWith('-sample'), (await page(slug)).includes('visibility: private')]).toEqual([slug, false, true]);
    expect(await slugs()).toHaveLength(left.length);
    expect((await slugs()).filter(slug => PURGED.some(name => slug.includes(name.toLowerCase())))).toEqual(PURGED.map(mine).sort());
  }, 120_000);
});
