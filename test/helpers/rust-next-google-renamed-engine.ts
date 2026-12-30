/**
 * Contacts that Google renames while a brain is on the rust-next engine, and that somebody writes on afterwards, with a made-up Google on this machine.
 *
 * 1. Protects: after the way back such a contact still has one page, with what somebody wrote on it and its private mark, however often the brain was moved.
 *    One that is purged stays away, one that Google deletes goes, and somebody's own page that names the contact stays his.
 * 2. Fails when: the page there, which keeps its address, isn't known as the contact's any more, so that a second one is made of it.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The old brain is PGLite, or Postgres with GBRAIN_TEST_COPY_DATABASE_URL.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyDatabase } from './empty-database.ts';
import { contact, madeUpGoogle } from './made-up-google.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!, POSTGRES = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const home = realpathSync(mkdtempSync(join(tmpdir(), 'gr-')));
const ME = 'olga@example.com';
const { people, server } = madeUpGoogle(ME);
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
const env = { ...rest, HOME: home, GBRAIN_HOME: home, TZ: 'UTC', GBRAIN_SEARCH_ARMS: 'keyword', FAKE_TOKEN: 'made-up', GBRAIN_GOOGLE_API_BASE_URL: `http://127.0.0.1:${server.port}`, GBRAIN_RUST_NEXT_BIN: PROGRAM };
const NAMES = ['Noted', 'Closed', 'Purged', 'Deleted', 'Untouched', 'Dropped'];
const called = (last: string) => NAMES.map((name, i) => contact(`c${i + 1}`, `${name} ${last}`, `${name.toLowerCase()}@example.com`));

async function gbrain(args: string[], stdin = '') {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, code, all: out + err };
}
const ok = async (args: string[], stdin = '') => { const r = await gbrain(args, stdin); expect(r.code, `gbrain ${args.join(' ')}\n${r.all}`).toBe(0); return r.out; };
const page = (slug: string) => ok(['get', slug, '--source', 'people']);
const revision = async (slug: string, ...more: string[]) => JSON.parse(await ok(['get', slug, '--source', 'people', '--json', ...more])).revision as string;
async function purge(slug: string, ...more: string[]) {
  const { code, all } = await gbrain(['delete', slug, '--source', 'people', '--purge', '--expected-revision', await revision(slug, ...more)]);
  expect([0, 19], all).toContain(code);
}
const over = async (slug: string, change: (text: string) => string) => ok(['put', slug, '--source', 'people', '--force'], change(await page(slug)));
const slugs = async () => (await ok(['list', '--source', 'people', '--limit', '50'])).split('\n').map(l => l.split('\t')[0]!).filter(Boolean).sort();
const sync = () => ok(['sync', '--source', 'people', '--no-embed']);
const dirs: string[] = [];
async function move() {
  dirs.push(join(home, `rust-${dirs.length}`));
  await ok(['engine', 'move', '--to', dirs.at(-1)!, '--leave-out', 'tasks']);
  await ok(['sources', 'add', 'people', '--kind', 'google']);
}
const THERE = [...NAMES.map(name => `people/${name.toLowerCase()}-example`), 'people/about-noted'].sort();

describe.skipIf(!PROGRAM)('contacts that Google renames while the brain is on the Rust engine', () => {
  beforeAll(async () => {
    people.all = called('Example');
    if (POSTGRES) await emptyDatabase(POSTGRES);
    await ok(['init', ...(POSTGRES ? ['--url', POSTGRES] : ['--pglite']), '--no-embedding', '--non-interactive']);
    await ok(['sources', 'add', 'people', '--kind', 'google', '--account', ME, '--access', 'env', '--token-env', 'FAKE_TOKEN', '--services', 'contacts']);
    await sync();
    await ok(['put', 'people/about-noted', '--source', 'people'], '---\ntype: person\ntitle: What I think\ngoogle_contact_id: people/c1\n---\n\nMy own page about them.\n');
    expect(await slugs()).toEqual(THERE);
  }, 120_000);
  afterAll(async () => { server.stop(true); for (const dir of dirs) await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore', stderr: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  test('each keeps its page there, and still has only that one when the brain is moved once more', async () => {
    await move();
    people.all = called('Sample');
    people.changed = people.all;
    await sync();
    for (const name of ['noted', 'purged', 'deleted']) await over(`people/${name}-example`, text => `${text.trim()}\n\nMy note on ${name}.\n`);
    await over('people/closed-example', text => text.replace(/^---\n/, '---\nvisibility: private\n'));
    expect(await slugs()).toEqual(THERE);
    await ok(['delete', 'people/dropped-example', '--source', 'people', '--expected-revision', await revision('people/dropped-example')]);
    const left = THERE.filter(slug => slug !== 'people/dropped-example');
    await ok(['engine', 'back']);
    // One that was only deleted there, and is purged here.
    await purge('people/dropped-example', '--include-deleted');
    await move();
    people.changed = people.all;
    await sync();
    expect(await slugs()).toEqual(left);
    expect((await page('people/noted-example')).split('My note on noted.')).toHaveLength(2);
    await ok(['engine', 'back']);
  }, 300_000);

  test('after the way back each has one page, what was purged stays away and what Google deletes goes', async () => {
    await purge('people/purged-example');
    await ok(['put', 'people/purged-example', '--source', 'people'], '---\ntype: person\ntitle: Mine\ngoogle_contact_id: people/c3\n---\n\nMy own page after the purge.\n');
    people.all = called('Third');
    people.changed = people.all.map((c, i) => (NAMES[i] === 'Deleted' ? { resourceName: c.resourceName, metadata: { deleted: true } } : c));
    await sync();
    expect(await slugs()).toEqual(['people/about-noted', 'people/closed-third', 'people/noted-third', 'people/purged-example', 'people/untouched-third']);
    const noted = await page('people/noted-third');
    expect([noted.split('My note on noted.').length, noted.includes('title: Noted Third')], noted).toEqual([2, true]);
    expect(await page('people/closed-third')).toContain('visibility: private');
    expect(await page('people/about-noted')).toContain('My own page about them.');
    expect(await page('people/purged-example')).toContain('My own page after the purge.');
  }, 120_000);
});
