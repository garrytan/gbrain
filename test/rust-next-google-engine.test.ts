/**
 * Gmail, contacts and calendar on the opt-in rust-next engine, with the real program and a made-up Google on this machine.
 *
 * 1. Protects: a page for each thread, contact and event that follows Google; what somebody wrote on it, its tags, dated entries and private mark stay;
 *    a page somebody deleted or purged isn't made again; one that goes because Google's item went comes back with it.
 * 2. Fails when: an unchanged second run saves; own text is written over; a page of the user's own is taken; or a short answer from Google deletes pages.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 * 4. No production seam: the commands run as their own processes; GBRAIN_GOOGLE_API_BASE_URL is the one all Google code has.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addThread } from './helpers/connector-holds-fixture.ts';
import { contact, event, type Item, madeUpGoogle } from './helpers/made-up-google.ts';

// The workflow that builds the engine runs the files it names. This brings the collectors along.
import './helpers/rust-next-collector-engine.ts';
import './helpers/rust-next-collector-command-engine.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'goog-')));
const dir = join(home, 'b');
const ME = 'olga@example.com';
const DAY = 86_400_000;
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;

const { mail, people, events, more, changed, server: google } = madeUpGoogle(ME);
const env = { ...rest, GBRAIN_HOME: home, HOME: home, TZ: 'UTC', PATH: rest.PATH!, FAKE_TOKEN: 'made-up', GBRAIN_GOOGLE_API_BASE_URL: `http://127.0.0.1:${google.port}` };

async function gbrain(args: string[], stdin = '', more: Record<string, string> = {}) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...env, ...more }, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, all: out + err };
}
const ok = async (args: string[], stdin = '', more = {}) => { const r = await gbrain(args, stdin, more); expect(r.code, r.all).toBe(0); return r.out; };
interface Ran { saved: number; deleted: number; waiting: number; failing: Array<{ item: string }>; errors: Record<string, string>; notes: string[] }
/** One `gbrain sync` of a source, and what it took from Google. */
const sync = async (source: string, ...how: string[]): Promise<Ran> => {
  const { out, all } = await gbrain(['sync', '--source', source, '--no-embed', '--json', ...how]);
  const said = JSON.parse(out);
  const ran = (said.sources ?? [said])[0].google;
  expect(ran, all).toBeDefined();
  return ran;
};
const did = (r: Ran) => [r.saved, r.deleted, r.waiting, r.errors];
const page = (slug: string, source: string) => ok(['get', slug, '--source', source]);
const over = (slug: string, source: string, text: string) => ok(['put', slug, '--source', source, '--force'], text);
const there = async (slug: string, source: string) => (await gbrain(['get', slug, '--source', source])).code === 0;
const drop = async (slug: string, source: string, ...how: string[]) => ok(['delete', slug, '--source', source, '--expected-revision', JSON.parse(await ok(['get', slug, '--source', source, '--json'])).revision, ...how]);
const slugs = (source: string): Record<string, string> => Object.fromEntries(readFileSync(join(dir, 'google', `${source}.items`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(i => [i.k, i.slug]));
const add = (source: string, services: string, ...more: string[]) => ok(['sources', 'add', source, '--kind', 'google', '--account', ME, '--services', services, '--access', 'env', '--token-env', 'FAKE_TOKEN', ...more]);
describe.skipIf(!PROGRAM)('Google on the rust-next engine', () => {
  beforeAll(async () => {
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM }));
    const repo = join(home, 'team');
    mkdirSync(repo);
    writeFileSync(join(repo, 'kettle.md'), '# Kettle\n\nA kettle\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'start']]) expect(Bun.spawnSync(['git', ...args], { cwd: repo }).exitCode).toBe(0);
    writeFileSync(join(home, 'sources.json'), JSON.stringify([{ source: 'team', root: repo, branch: 'main' }]));
    expect(await Bun.spawn([PROGRAM, 'create', dir, '--columns', '{"tiny_4":4}', '--sources', join(home, 'sources.json')], { stdout: 'ignore' }).exited).toBe(0);
    writeFileSync(join(home, 'changes.jsonl'), [{ PutSettings: { owner: 'olga' } }, { PutSource: { id: 'team' } }, ...['olga', 'alice'].map(m => ({ PutMember: { id: m, email: `${m}@example.com` } }))].map(c => `${JSON.stringify({ change: c })}\n`).join(''));
    writeFileSync(join(home, 'vectors.jsonl'), '');
    expect(await Bun.spawn([PROGRAM, 'load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl')], { stdout: 'ignore' }).exited).toBe(0);
    addThread(mail, 'aaa1', Date.now() - 3 * DAY, 'The quagswick kettle whistles.', 'Kettle');
    addThread(mail, 'aaa2', Date.now() - 2 * DAY, 'Second thread.', 'Second');
    addThread(mail, 'aaa3', Date.now() - DAY, 'Third thread.', 'Third');
  }, 60_000);
  afterAll(async () => { google.stop(true); await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  test('a thread has a page that only the owner reads, and an unchanged second run saves nothing', async () => {
    await add('mail', 'gmail');
    expect(did(await sync('mail'))).toEqual([3, 0, 0, {}]);
    expect(await page(slugs('mail')['t:aaa1']!, 'mail')).toContain('quagswick kettle');
    const fetched = mail.fetched.length;
    expect(did(await sync('mail'))).toEqual([0, 0, 0, {}]);
    expect(mail.fetched.length).toBe(fetched);
    const list = JSON.parse(await ok(['sources', 'list', '--json']));
    expect((list.sources ?? list).find((s: { id: string }) => s.id === 'mail').federated).toBe(false);
    expect(await ok(['sources', 'status', 'mail'])).toContain('Google: 0 saved');
    expect(JSON.parse((await gbrain(['google', 'status', '--json'])).out).linked_sources).toEqual([{ id: 'mail', account: ME }]);
  }, 60_000);

  test('own text, tags, dated entries, facts and the private mark stay when a thread goes on', async () => {
    const slug = slugs('mail')['t:aaa1']!;
    const before = await page(slug, 'mail');
    await over(slug, 'mail', `${before.trim().replace(/^---\n/, '---\nvisibility: private\n').replace(/^tags:.*\n/m, line => `${line}  - my-own-tag\n`)}\n\nMy own note about it.\n`);
    await ok(['timeline-add', slug, '2026-11-02', 'A dated entry'], '', { GBRAIN_SOURCE: 'mail' });
    const marked = await page(slug, 'mail');
    for (let i = 0; i < 2; i++) {
      more('aaa1', `Message number ${i}`);
      expect(did(await sync('mail'))).toEqual([1, 0, 0, {}]);
      const text = await page(slug, 'mail');
      for (const has of ['quagswick kettle', `Message number ${i}`, 'My own note about it.', 'A dated entry', 'visibility: private']) expect(text.split(has).length, `${has}\n${marked}\n=====\n${text}`).toBe(2);
      if (marked.includes('my-own-tag')) expect(text).toContain('my-own-tag');
    }
  }, 60_000);

  test('a page that somebody deleted or purged isn\'t made again', async () => {
    const [two, three] = [slugs('mail')['t:aaa2']!, slugs('mail')['t:aaa3']!];
    await drop(two, 'mail');
    await drop(three, 'mail', '--purge');
    for (const text of ['Going on', 'And on']) {
      more('aaa2', text);
      more('aaa3', text);
      changed('aaa2', 'aaa3');
      expect(did(await sync('mail'))).toEqual([0, 0, 0, {}]);
    }
    expect(did(await sync('mail', '--full')).slice(1)).toEqual([0, 0, {}]);
    expect([await there(two, 'mail'), await there(three, 'mail')]).toEqual([false, false]);
    // The page counts when the file of the items is lost: what was written on it stays, and what was deleted stays so.
    rmSync(join(dir, 'google', 'mail.items'));
    more('aaa1', 'After the loss');
    changed('aaa1', 'aaa2');
    expect(did(await sync('mail'))).toEqual([1, 0, 0, {}]);
    const text = await page(slugs('mail')['t:aaa1']!, 'mail');
    for (const has of ['After the loss', 'My own note about it.', 'A dated entry', 'visibility: private']) expect(text.split(has).length).toBe(2);
    expect(await there(two, 'mail')).toBe(false);
  }, 60_000);

  test('a thread in the trash takes its page along, and brings it back with what was on it', async () => {
    addThread(mail, 'aaa4', Date.now() - DAY, 'Fourth thread.', 'Fourth');
    changed('aaa4');
    expect(did(await sync('mail'))).toEqual([1, 0, 0, {}]);
    const slug = slugs('mail')['t:aaa4']!;
    await over(slug, 'mail', `${(await page(slug, 'mail')).trim()}\n\nA note on the fourth.\n`);
    mail.threads.get('aaa4')!.messages[0]!.labelIds = ['TRASH'];
    changed('aaa4');
    expect(did(await sync('mail'))).toEqual([0, 1, 0, {}]);
    expect(await there(slug, 'mail')).toBe(false);
    mail.threads.get('aaa4')!.messages[0]!.labelIds = ['INBOX'];
    changed('aaa4');
    expect(did(await sync('mail'))).toEqual([1, 0, 0, {}]);
    const text = await page(slug, 'mail');
    for (const has of ['Fourth thread.', 'A note on the fourth.']) expect(text.split(has).length).toBe(2);
    // Purged while it was away, it stays away.
    mail.threads.get('aaa4')!.messages[0]!.labelIds = ['TRASH'];
    changed('aaa4');
    expect(did(await sync('mail'))).toEqual([0, 1, 0, {}]);
    const { revision: at } = JSON.parse(await ok(['get', slug, '--source', 'mail', '--include-deleted', '--json']));
    await ok(['delete', slug, '--source', 'mail', '--purge', '--expected-revision', at]);
    mail.threads.get('aaa4')!.messages[0]!.labelIds = ['INBOX'];
    changed('aaa4');
    expect(did(await sync('mail'))).toEqual([0, 0, 0, {}]);
    expect(await there(slug, 'mail')).toBe(false);
  }, 60_000);

  test('a note on a private page is not lost when a message of the thread goes', async () => {
    addThread(mail, 'aab1', Date.now() - DAY, 'Fifth thread.', 'Fifth');
    more('aab1', 'A second message.');
    expect(did(await sync('mail'))).toEqual([1, 0, 0, {}]);
    const slug = slugs('mail')['t:aab1']!;
    await over(slug, 'mail', (await page(slug, 'mail')).replace(/^---\n/, '---\nvisibility: private\n'));
    more('aab1', 'A third message.');
    expect(did(await sync('mail'))).toEqual([1, 0, 0, {}]);
    await over(slug, 'mail', (await page(slug, 'mail')).replace('Fifth thread.', 'Fifth thread.\n\nA note in the middle.\n'));
    mail.threads.get('aab1')!.messages.pop();
    changed('aab1');
    const ran = await sync('mail');
    expect([ran.saved, ran.notes]).toEqual([0, [expect.stringContaining(slug)]]);
    expect(await page(slug, 'mail')).toContain('A note in the middle.');
  }, 60_000);

  test('an expired history, a thread that fails and a usage limit lose nothing', async () => {
    addThread(mail, 'aaa5', Date.now() - DAY / 2, 'Fifth thread.', 'Fifth');
    addThread(mail, 'aaa6', Date.now() - DAY / 2, 'Sixth thread.', 'Sixth');
    mail.failThreads.set('aaa5', 403);
    mail.historyExpired = true;
    const ran = await sync('mail');
    mail.historyExpired = false;
    expect([ran.failing.map(f => f.item), ran.waiting, slugs('mail')['t:aaa6'] !== undefined]).toEqual([['t:aaa5'], 1, true]);
    mail.failThreads.clear();
    changed();
    expect(did(await sync('mail'))).toEqual([1, 0, 0, {}]);
    addThread(mail, 'aaa7', Date.now() - DAY / 2, 'Seventh thread.', 'Seventh');
    mail.rateLimited.add('aaa7');
    changed('aaa7');
    const limited = await sync('mail');
    expect([limited.waiting, Object.keys(limited.errors)]).toEqual([1, ['gmail']]);
    mail.rateLimited.clear();
    changed();
    expect(did(await sync('mail'))).toEqual([1, 0, 0, {}]);
  }, 120_000);

  test('what went at Google while the change list had expired goes, and what a complete list only left out stays', async () => {
    addThread(mail, 'aaa8', Date.now() - 3 * DAY, 'Eighth thread.', 'Eighth');
    changed('aaa8');
    expect(did(await sync('mail'))).toEqual([1, 0, 0, {}]);
    const eighth = slugs('mail')['t:aaa8']!;
    mail.threads.delete('aaa8');
    mail.historyExpired = true;
    const ran = await sync('mail');
    mail.historyExpired = false;
    changed();
    expect([ran.deleted, ran.errors, await there(eighth, 'mail')]).toEqual([1, {}, false]);

    const now = Date.now();
    events.all = [event('x0', 'Of the first calendar', now + DAY)];
    await add('meetings', 'calendar', '--calendar-id', 'first@example.com');
    expect(did(await sync('meetings'))).toEqual([1, 0, 0, {}]);
    await add('meetings', 'calendar', '--calendar-id', 'second@example.com');
    events.all = [event('x1', 'Cancelled', now + DAY), event('x2', 'Still on', now + DAY)];
    expect(did(await sync('meetings'))).toEqual([2, 0, 0, {}]);
    const is = slugs('meetings');
    const [, on] = events.all;
    events.all = Object.assign([] as Item[], { find: (ask: (e: Item) => boolean) => [on!].find(ask) });
    events.expired = true;
    expect(did(await sync('meetings'))).toEqual([0, 1, 0, {}]);
    expect(await Promise.all(['e:x0', 'e:x1', 'e:x2'].map(k => there(is[k]!, 'meetings')))).toEqual([true, false, true]);
  }, 120_000);

  test('contacts of one name each have a page, a page of the user\'s own stays, and one that went goes', async () => {
    people.all = [contact('c1', 'Bob Example', 'bob@example.com'), contact('c2', 'Bob Example', 'other@example.com'), contact('c3', 'Carol Example', 'carol@example.com')];
    await add('folk', 'contacts');
    const mine = '---\ntype: person\ntitle: Carol Example\n---\n\nI wrote this myself.\n';
    await ok(['put', 'people/carol-example', '--source', 'folk'], mine);
    const ran = await sync('folk');
    expect([ran.saved, ran.notes.join(' ')]).toEqual([2, expect.stringContaining('people/carol-example')]);
    expect(await page('people/carol-example', 'folk')).toContain('I wrote this myself.');
    const is = slugs('folk');
    expect(is['c:people/c1']).not.toBe(is['c:people/c2']!);
    expect(did(await sync('folk'))).toEqual([0, 0, 0, {}]);
    // A new name keeps the page's address and what is on it.
    await over(is['c:people/c1']!, 'folk', `${(await page(is['c:people/c1']!, 'folk')).trim()}\n\nLikes kettles.\n`);
    people.all[0] = contact('c1', 'Bob Sample', 'bob@example.com');
    people.changed = [people.all[0]!, { resourceName: 'people/c2', metadata: { deleted: true } }];
    expect(did(await sync('folk'))).toEqual([1, 1, 0, {}]);
    const text = await page(is['c:people/c1']!, 'folk');
    for (const has of ['Bob Sample', 'Likes kettles.']) expect(text).toContain(has);
    expect(await there(is['c:people/c2']!, 'folk')).toBe(false);
    // The token is no longer good: the whole list counts.
    people.all = [people.all[0]!, contact('c4', 'Dora Example', 'dora@example.com')];
    people.expired = true;
    expect(did(await sync('folk'))).toEqual([1, 0, 0, {}]);
  }, 60_000);

  test('a contact comes in once the page that somebody wrote under its name was deleted or has another name', async () => {
    people.all = [contact('n1', 'Dan Example', 'dan@example.com'), contact('n2', 'Eve Example', 'eve@example.com')];
    await add('names', 'contacts');
    for (const name of ['dan', 'eve']) await ok(['put', `people/${name}-example`, '--source', 'names'], `---\ntype: person\ntitle: My page\n---\n\nMy own words.\n`);
    expect((await sync('names')).saved).toBe(0);
    await drop('people/dan-example', 'names');
    const folder = ((JSON.parse(await ok(['sources', 'list', '--json'])).sources) as Array<{ id: string; local_path: string }>).find(s => s.id === 'names')!.local_path;
    for (const args of [['mv', 'people/eve-example.md', 'people/my-eve.md'], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'renamed']]) expect(Bun.spawnSync(['git', ...args], { cwd: folder }).exitCode).toBe(0);
    await sync('names');
    people.changed = people.all;
    await sync('names');
    for (const name of ['dan', 'eve']) expect(await page(`people/${name}-example`, 'names')).toContain(`${name}@example.com`);
    expect(await page('people/my-eve', 'names')).toContain('My own words.');
    expect(await page('people/my-eve', 'names')).not.toContain('eve@example.com');
  }, 60_000);

  test('a page that an earlier version took for the contact\'s is given up, and one of its own is known again without its line', async () => {
    const at = (file: string) => join(dir, 'google', `taken.${file}`), lines = () => readFileSync(at('items'), 'utf8').split('\n').filter(Boolean);
    const say = (name: string, mail: string) => { const c = contact(name === 'Dan' ? 'q1' : 'q2', `${name} Example`, mail); people.all = [...people.all.filter(p => p.resourceName !== c.resourceName), c]; people.changed = [c]; };
    people.all = [contact('q2', 'Dora Example', 'dora@example.com')];
    await add('taken', 'contacts');
    await ok(['put', 'people/dan-example', '--source', 'taken'], '---\ntype: person\ntitle: Dan Example\ngoogle_contact_id: people/q1\naliases: [Dan]\nemails: [dan@copied.example]\n---\n\nMy own words.\n\nContact: dan@copied.example. [Source: Google Contacts]\n');
    await sync('taken');
    await over('people/dora-example', 'taken', `${(await page('people/dora-example', 'taken')).trim()}\n\nLikes kettles.\n`);
    // As an earlier version left it: Google's text below yours, and the line that says it's the contact's.
    await over('people/dan-example', 'taken', `${(await page('people/dan-example', 'taken')).trim()}\n\nContact: dan@example.com. [Source: Google Contacts]\n`);
    const mine = await page('people/dan-example', 'taken'), { revision } = JSON.parse(await ok(['get', 'people/dan-example', '--source', 'taken', '--json']));
    writeFileSync(at('items'), `${JSON.stringify({ k: 'c:people/q1', slug: 'people/dan-example', revision })}\n`, { flag: 'a' });
    const { made_pages, ...earlier } = JSON.parse(readFileSync(at('json'), 'utf8'));
    expect(made_pages).toBe(true);
    writeFileSync(at('json'), JSON.stringify(earlier));
    say('Dan', 'dan@new.example');
    expect((await sync('taken')).notes.join(' ')).toContain('people/dan-example');
    const own = slugs('taken')['c:people/q1']!;
    expect([await page('people/dan-example', 'taken'), own.startsWith('people/dan-example-'), (await page(own, 'taken')).includes('dan@new.example')]).toEqual([mine, true, true]);
    // A restored backup brings an older list, or none: her page is hers by its first text.
    for (const [n, lose] of [() => writeFileSync(at('items'), `${lines().filter(l => !l.includes('people/q2"')).join('\n')}\n`), () => rmSync(at('items'))].entries()) {
      lose();
      say('Dora', `dora@${n}.example`);
      people.changed = people.all;
      await sync('taken');
      const text = await page('people/dora-example', 'taken');
      expect([text.includes(`dora@${n}.example`), text.includes('Likes kettles.')]).toEqual([true, true]);
      expect((await ok(['list', '--source', 'taken', '--limit', '50'])).split('\n').map(l => l.split('\t')[0]!).filter(Boolean).sort()).toEqual(['people/dan-example', own, 'people/dora-example']);
    }
    people.all = [];
    people.changed = ['q1', 'q2'].map(id => ({ resourceName: `people/${id}`, metadata: { deleted: true } }));
    expect((await sync('taken')).deleted).toBe(2);
    expect([await page('people/dan-example', 'taken'), await there(own, 'taken'), await there('people/dora-example', 'taken')]).toEqual([mine, false, false]);
  }, 120_000);

  test('a copy that somebody made of a contact\'s page is given up too, and stays when the contact goes', async () => {
    const at = (file: string) => join(dir, 'google', `twins.${file}`);
    people.all = [contact('f1', 'Fay Example', 'fay@example.com'), contact('f2', 'Fay Example', 'other@example.com')];
    await add('twins', 'contacts');
    expect((await sync('twins')).saved).toBe(2);
    const [k, own] = Object.entries(slugs('twins')).find(([, slug]) => slug !== 'people/fay-example')!;
    await ok(['put', 'people/my-fay', '--source', 'twins'], `${(await page(own, 'twins')).trim()}\n\nMy own words.\n`);
    const mine = await page('people/my-fay', 'twins'), { revision } = JSON.parse(await ok(['get', 'people/my-fay', '--source', 'twins', '--json']));
    // As an earlier version left it, which took the last page with the id.
    writeFileSync(at('items'), `${JSON.stringify({ k, slug: 'people/my-fay', revision })}\n`, { flag: 'a' });
    const { made_pages, ...earlier } = JSON.parse(readFileSync(at('json'), 'utf8'));
    expect(made_pages).toBe(true);
    writeFileSync(at('json'), JSON.stringify(earlier));
    people.changed = [contact(k.split('/')[1]!, 'Fay Example', 'fay@new.example')];
    expect((await sync('twins')).notes.join(' ')).toContain('people/my-fay');
    expect([await page('people/my-fay', 'twins'), slugs('twins')[k], (await page(own, 'twins')).includes('fay@new.example')]).toEqual([mine, own, true]);
    people.changed = [{ resourceName: k.slice(2), metadata: { deleted: true } }];
    expect((await sync('twins')).deleted).toBe(1);
    expect([await page('people/my-fay', 'twins'), await there(own, 'twins'), await there('people/fay-example', 'twins')]).toEqual([mine, false, true]);
  }, 60_000);

  test('a contact\'s page beside somebody\'s private page about it is private too, and stays so', async () => {
    const at = (file: string) => join(dir, 'google', `shut.${file}`), closed = (text: string) => /^visibility: private$/m.test(text);
    const note = (id: string, type = 'note') => `---\ntype: ${type}\ntitle: Mine\ngoogle_contact_id: people/${id}\nvisibility: private\n---\n\nMy own words.\n`;
    people.all = [contact('s2', 'Gus Example', 'gus@example.com'), contact('s3', 'Hal Example', 'hal@example.com')];
    await add('shut', 'contacts');
    expect((await sync('shut')).saved).toBe(2);
    const first = slugs('shut');
    await ok(['put', 'people/gia-example', '--source', 'shut'], note('s1', 'person'));
    await ok(['put', 'notes/gus', '--source', 'shut'], note('s2'));
    // As an earlier version left it: what Google said of one contact went to somebody's own page.
    const { revision } = JSON.parse(await ok(['get', 'notes/gus', '--source', 'shut', '--json']));
    writeFileSync(at('items'), `${JSON.stringify({ k: 'c:people/s2', slug: 'notes/gus', revision })}\n`, { flag: 'a' });
    const { made_pages, ...earlier } = JSON.parse(readFileSync(at('json'), 'utf8'));
    expect(made_pages).toBe(true);
    writeFileSync(at('json'), JSON.stringify(earlier));
    for (const n of [1, 2]) {
      people.changed = [contact('s1', 'Gia Example', `gia@${n}.example`), contact('s2', 'Gus Example', `gus@${n}.example`), contact('s3', 'Hal Example', `hal@${n}.example`)];
      await sync('shut');
      const is = slugs('shut');
      expect(is['c:people/s2']).toBe(first['c:people/s2']!);
      for (const [id, name, shut] of [['s1', 'gia', true], ['s2', 'gus', true], ['s3', 'hal', false]] as const) {
        const text = await page(is[`c:people/${id}`]!, 'shut');
        expect([text.includes(`${name}@${n}.example`), closed(text)]).toEqual([true, shut]);
      }
      for (const mine of ['people/gia-example', 'notes/gus']) expect((await page(mine, 'shut')).includes('@')).toBe(false);
    }
  }, 120_000);

  test('a contact that gets a new ID at Google keeps its page, its private mark and its purge', async () => {
    const at = (id: string, name: string, company: string, ...earlier: string[]): Item => ({ ...contact(id, name, `${id}@example.com`), organizations: [{ name: company }], metadata: { previousResourceNames: earlier } });
    people.all = [at('i1', 'Gail Example', 'Old Company'), at('i2', 'Hugo Example', 'Old Company'), at('i3', 'Ines Example', 'Old Company')];
    await add('ids', 'contacts');
    expect((await sync('ids')).saved).toBe(3);
    await over('people/gail-example', 'ids', (await page('people/gail-example', 'ids')).replace(/^---\n/, '---\nvisibility: private\n'));
    await drop('people/hugo-example', 'ids', '--purge');
    people.changed = [{ resourceName: 'people/i1', metadata: { deleted: true } }, at('j1', 'Gail Example', 'New Company', 'people/i1'), at('j2', 'Hugo Example', 'New Company', 'people/i2')];
    expect(did(await sync('ids'))).toEqual([1, 0, 0, {}]);
    const is = async () => [slugs('ids'), await page('people/gail-example', 'ids'), await there('people/hugo-example', 'ids')];
    const same = { 'c:people/i1': 'people/gail-example', 'c:people/i2': 'people/hugo-example', 'c:people/i3': 'people/ines-example' };
    expect(await is()).toEqual([same, expect.stringMatching(/visibility: private[^]*New Company/), false]);
    // A complete list says no earlier IDs.
    people.all = [at('j1', 'Gail Example', 'Newer Company'), at('j2', 'Hugo Example', 'Newer Company'), people.all[2]!];
    people.changed = [];
    expect(did(await sync('ids', '--full'))).toEqual([1, 0, 0, {}]);
    expect(await is()).toEqual([same, expect.stringMatching(/visibility: private[^]*Newer Company/), false]);
    people.changed = [{ resourceName: 'people/j1', metadata: { deleted: true } }];
    expect(did(await sync('ids'))).toEqual([0, 1, 0, {}]);
  }, 60_000);

  test('a list that lacks more than 200 contacts deletes none of them', async () => {
    people.all = Array.from({ length: 201 }, (_, i) => contact(`m${i}`, `Person Number ${i}`, `p${i}@example.com`));
    await add('many', 'contacts');
    expect((await sync('many')).saved).toBe(201);
    people.all = [];
    people.expired = true;
    const ran = await sync('many');
    expect([ran.deleted, ran.errors.contacts]).toEqual([0, expect.stringContaining('201 contacts')]);
    expect(await there(slugs('many')['c:people/m7']!, 'many')).toBe(true);
    // The next runs say it too, until it's right again or somebody says that it is.
    expect((await sync('many')).errors.contacts).toContain('201 contacts');
    people.all = [contact('m7', 'Person Number 7', 'p7@example.com')];
    const { out } = await gbrain(['sync', '--source', 'many', '--no-embed', '--json'], '', { GBRAIN_ALLOW_MASS_RECONCILE: '1' });
    const last = JSON.parse(out);
    expect(did((last.sources ?? [last])[0].google)).toEqual([0, 200, 0, {}]);
    expect(did(await sync('many'))).toEqual([0, 0, 0, {}]);
  }, 180_000);

  test('events have pages while they\'re in range, keep their address when they move, and go when cancelled', async () => {
    const now = Date.now();
    events.all = [event('e1', 'Tea', now + 2 * DAY), event('e2', 'Far off', now + 400 * DAY), event('e3', 'Lunch', now + 3 * DAY)];
    await add('days', 'calendar');
    expect(did(await sync('days'))).toEqual([2, 0, 0, {}]);
    const is = slugs('days');
    expect(did(await sync('days'))).toEqual([0, 0, 0, {}]);
    events.all[0] = event('e1', 'Tea', now + 5 * DAY);
    events.changed = [events.all[0]!, { id: 'e3', status: 'cancelled' }];
    expect(did(await sync('days'))).toEqual([1, 1, 0, {}]);
    expect(await page(is['e:e1']!, 'days')).toContain(new Date(now + 5 * DAY).toISOString().slice(0, 10));
    expect(await there(is['e:e3']!, 'days')).toBe(false);
    events.changed = [event('e1', 'Tea', now + 400 * DAY)];
    expect(did(await sync('days'))).toEqual([0, 1, 0, {}]);
    events.all = [event('e1', 'Tea', now + 4 * DAY)];
    expect(did(await sync('days', '--full'))).toEqual([1, 0, 0, {}]);
    // A list that leaves out an event that is still there takes no page away.
    const [tea] = events.all;
    events.all = Object.assign([] as Item[], { find: () => tea });
    expect(did(await sync('days', '--full'))).toEqual([0, 0, 0, {}]);
    events.all = [];
    expect(did(await sync('days', '--full'))).toEqual([0, 1, 0, {}]);
    // Going further back reads what was before.
    events.all = [event('e9', 'Long ago', now - 200 * DAY)];
    expect(did(await sync('days'))).toEqual([0, 0, 0, {}]);
    await add('days', 'calendar', '--history-days', '300');
    expect(did(await sync('days'))).toEqual([1, 0, 0, {}]);
    expect(did(await sync('days'))).toEqual([0, 0, 0, {}]);
  }, 60_000);

  test('what isn\'t there yet is refused, and the same command again changes the settings', async () => {
    for (const [args, says] of [
      [['sources', 'add', 'x1', '--kind', 'google', '--account', ME, '--access', 'gbrainio'], 'gbrain.io'], [['sources', 'add', 'x1', '--kind', 'slack'], 'slack'], [['sources', 'add', 'x1', '--kind', 'google'], '--account'],
      [['sources', 'add', 'x1', '--kind', 'google', '--account', ME, '--private-senders-file', '/tmp/none'], '--private-senders-file'], [['sources', 'add', 'mail', '--kind', 'google', '--account', 'alice@example.com', '--access', 'env', '--token-env', 'FAKE_TOKEN'], 'already'], [['google', 'setup'], 'google connect'],
    ] as Array<[string[], string]>) {
      const said = await gbrain(args);
      expect([said.code === 0, said.all]).toEqual([false, expect.stringContaining(says)]);
    }
    await add('mail', 'gmail', '--redact-credentials', '--history-days', '30');
    const kept = JSON.parse(readFileSync(join(dir, 'google', 'mail.json'), 'utf8'));
    expect([kept.redact_credentials, kept.config.g_history_days, kept.gmail.history !== undefined]).toEqual([true, 30, true]);
    const isOpen = async () => JSON.parse(await ok(['sources', 'list', '--json'])).sources.find((s: { id: string }) => s.id === 'mail').federated;
    for (const [how, open] of [['--federated', true], ['--json', true], ['--no-federated', false], ['--json', false]] as const) {
      const said = await add('mail', 'gmail', ...new Set([how, '--json']));
      expect([JSON.parse(said).federated, await isOpen()]).toEqual([open, open]);
    }
    const file = join(dir, 'google', 'mail.json');
    writeFileSync(file, JSON.stringify({ ...kept, config: { ...kept.config, g_private_senders_file: '/tmp/none' } }));
    expect((await gbrain(['sync', '--source', 'mail'])).all).toContain('private senders');
    writeFileSync(file, JSON.stringify(kept));
  }, 60_000);
});
