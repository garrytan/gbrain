/**
 * A Google source of a brain that `gbrain engine move` brought to the rust-next engine, with a made-up Google on this machine that both engines read.
 *
 * 1. Protects: `gbrain sources add <name> --kind google` goes on where the old brain stopped: one page for each item, with what somebody wrote on it, its
 *    private mark and what the old brain redacted, and what somebody purged on either side stays away. A page that was only deleted in the old brain comes
 *    back with its next message, as it did there, with its note and its mark.
 * 2. Fails when: a purged item comes back, a note or a mark is lost or doubled, everything is read again, or a setting that isn't there yet is taken over in silence, or the owner
 *    of a source that `gbrain sources add` refuses is sent to that command.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The old brain is PGLite, or Postgres with GBRAIN_TEST_COPY_DATABASE_URL.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { addThread } from './connector-holds-fixture.ts';
import { emptyDatabase } from './empty-database.ts';
import { contact, event, madeUpGoogle } from './made-up-google.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!, POSTGRES = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const home = realpathSync(mkdtempSync(join(tmpdir(), 'gm-')));
const dir = join(home, 'rust');
const ME = 'olga@example.com';
const DAY = 86_400_000;
const { mail, people, events, more, changed, server } = madeUpGoogle(ME);
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
const env = { ...rest, HOME: home, GBRAIN_HOME: home, TZ: 'UTC', GBRAIN_SEARCH_ARMS: 'keyword', FAKE_TOKEN: 'made-up', GBRAIN_GOOGLE_API_BASE_URL: `http://127.0.0.1:${server.port}`, GBRAIN_RUST_NEXT_BIN: PROGRAM };

async function gbrain(args: string[], stdin = '') {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, all: out + err };
}
const ok = async (args: string[], stdin = '') => { const r = await gbrain(args, stdin); expect(r.code, `gbrain ${args.join(' ')}\n${r.all}`).toBe(0); return r.out; };
const page = (slug: string) => ok(['get', slug, '--source', 'mail']);
const there = async (slug: string) => (await gbrain(['get', slug, '--source', 'mail'])).code === 0;
const over = (slug: string, text: string) => ok(['put', slug, '--source', 'mail', '--force'], text);
/** 19: the page is gone, and the old engine can't promise that nothing else says it. */
const drop = async (slug: string, ...how: string[]) => { const { code, all } = await gbrain(['delete', slug, '--source', 'mail', '--expected-revision', JSON.parse(await ok(['get', slug, '--source', 'mail', '--json'])).revision, ...how]); expect([0, 19], all).toContain(code); };
const slugOf = async (title: string) => { const line = (await ok(['list', '--source', 'mail', '--limit', '50'])).split('\n').find(l => l.endsWith(`\t${title}`)); expect(line, title).toBeDefined(); return line!.split('\t')[0]!; };
const times = (text: string, has: string) => text.split(has).length - 1;
const sync = async () => { const { out, all } = await gbrain(['sync', '--source', 'mail', '--no-embed', '--json']); const said = JSON.parse(out); const ran = (said.sources ?? [said])[0].google; expect(ran, all).toBeDefined(); return ran; };
const TITLES = ['Kettle', 'Noted', 'Purged', 'Purged long ago', 'Deleted', 'Purged later', 'Trashed', 'Edited later', 'Trashed later', 'Private', 'Deleted noted', 'Deleted late', 'Restored', 'Deleted dated'];
const TABLE = '## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Olga plans a surprise | fact | 0.9 | private | medium |  |  | chat |  |\n<!--- gbrain:facts:end -->\n';
const slugs: Record<string, string> = {};
const REFUSED = 'tiers: it gets no new mail, contacts or events here, because the rust-next engine doesn\'t have ingest tiers yet. Its pages stay. gbrain engine back ';

describe.skipIf(!PROGRAM)('a Google source of a moved brain', () => {
  beforeAll(async () => {
    TITLES.forEach((title, i) => addThread(mail, `aa${i.toString(16)}`, Date.now() - (i + 1) * DAY / 4, `The first message of ${title}.`, title));
    mail.threads.get('aa0')!.messages[0]!.body = 'Your verification code is 482913. The first message of Kettle.';
    people.all = [contact('c1', 'Bob Example', 'bob@example.com'), contact('c2', 'Carol Example', 'carol@example.com'), contact('c3', 'Dora Example', 'dora@example.com'), contact('c5', 'Fay Example', 'fay@example.com'), contact('c6', 'Gus Example', 'gus@example.com')];
    events.all = [event('e1', 'Tea', Date.now() + 2 * DAY), event('e2', 'Lunch', Date.now() + 3 * DAY)];
    if (POSTGRES) await emptyDatabase(POSTGRES);
    await ok(['init', ...(POSTGRES ? ['--url', POSTGRES] : ['--pglite']), '--no-embedding', '--non-interactive']);
    await ok(['config', 'set', 'google.gmail.redact_credentials', 'true']);
    await ok(['sources', 'add', 'mail', '--kind', 'google', '--account', ME, '--access', 'env', '--token-env', 'FAKE_TOKEN', '--history-days', '60']);
    await ok(['sources', 'add', 'tiers', '--kind', 'google', '--account', ME, '--access', 'env', '--token-env', 'FAKE_TOKEN', '--services', 'gmail', '--ingest-tiers']);
    await ok(['sync', '--source', 'tiers', '--no-embed']);
    await ok(['sync', '--source', 'mail', '--no-embed']);
    for (const title of [...TITLES, 'Bob Example', 'Carol Example', 'Dora Example', 'Fay Example', 'Gus Example', 'Tea', 'Lunch']) slugs[title] = await slugOf(title);
    await over(slugs.Noted!, `${(await page(slugs.Noted!)).trim()}\n\nMy note from before the move.\n`);
    await over(slugs.Private!, (await page(slugs.Private!)).replace(/^---\n/, '---\nvisibility: private\n'));
    await over(slugs['Carol Example']!, `${(await page(slugs['Carol Example']!)).trim()}\n\nCarol likes kettles.\n`);
    for (const title of ['Purged', 'Purged long ago', 'Dora Example', 'Fay Example']) await drop(slugs[title]!, '--purge');
    await over(slugs['Deleted noted']!, `${(await page(slugs['Deleted noted']!)).replace(/^---\n/, '---\ntags: [surprise]\n').trim()}\n\nMy note on a deleted page.\n\n${TABLE}`);
    await over(slugs['Deleted late']!, `${(await page(slugs['Deleted late']!)).replace(/^---\n/, '---\nvisibility: private\n').trim()}\n\nMy note on a deleted page.\n`);
    await over(slugs['Deleted dated']!, `${(await page(slugs['Deleted dated']!)).trim()}\n\n<!-- timeline -->\n\n- **2026-01-02** | Tea with Olga.\n\n${TABLE}`);
    for (const title of ['Deleted', 'Deleted noted', 'Deleted late', 'Deleted dated']) await drop(slugs[title]!);
    await over(slugs.Trashed!, `${(await page(slugs.Trashed!)).replace(/^---\n/, '---\nvisibility: private\n').trim()}\n\nMy note on a trashed mail.\n`);
    mail.threads.get('aa6')!.messages[0]!.labelIds = ['TRASH'];
    changed('aa6');
    await ok(['sync', '--source', 'mail', '--no-embed']);
    expect(await there(slugs.Trashed!)).toBe(false);
    // Purges from before they noted the item have only the text's hash.
    const old = POSTGRES ? new PostgresEngine() : new PGLiteEngine();
    await old.connect(POSTGRES ? { engine: 'postgres', database_url: POSTGRES } : { engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
    try { expect(await old.executeRaw("DELETE FROM page_purges WHERE content_hash LIKE 'item:%' AND slug = ANY($1::text[]) RETURNING 1", [[slugs['Purged long ago'], slugs['Dora Example']]])).not.toEqual([]);
      // A source from before the brain had one writer for each folder, and only synced since: no writer is entered for its folder.
      expect(await old.executeRaw("DELETE FROM persistence_source_bindings WHERE source_id = 'tiers' RETURNING 1")).toHaveLength(1); } finally { await old.disconnect(); }
    const moved = await ok(['engine', 'move', '--to', dir, '--leave-out', 'tasks']);
    expect(moved).toContain('gbrain sources add mail --kind google');
    expect(moved).toContain(REFUSED);
    expect(moved).not.toContain('gbrain sources add tiers');
  }, 300_000);
  afterAll(async () => { server.stop(true); await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore', stderr: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  test('another account and settings that aren\'t there yet are refused, and nothing is written', async () => {
    for (const [args, says] of [[['mail', '--kind', 'google', '--account', 'alice@example.com'], 'already'], [['tiers', '--kind', 'google'], 'ingest tiers'], [['default', '--kind', 'google', '--account', ME], 'not one of Google']] as Array<[string[], string]>) {
      const said = await gbrain(['sources', 'add', ...args]);
      expect([said.code === 0, said.all]).toEqual([false, expect.stringContaining(says)]);
    }
    expect(existsSync(join(dir, 'google'))).toBe(false);
    const says = 'mail: it gets no new mail, contacts or events until you run gbrain sources add mail --kind google';
    // This engine can't take the other one, so its owner hears why and what does help, not the command that was just refused.
    const both = async () => [(await gbrain(['sync', '--no-embed'])).all, (await gbrain(['doctor', '--only', 'rust_upkeep'])).all];
    for (const all of await both()) {
      expect(all).toContain(says);
      expect(all).toContain(REFUSED);
      expect(all).toContain('gbrain sources archive tiers ends this reminder');
      expect(all).not.toContain('gbrain sources add tiers');
    }
    await ok(['sources', 'archive', 'tiers']);
    for (const all of await both()) expect([all.includes(says), all.includes('tiers: it gets')]).toEqual([true, false]);
    await ok(['sources', 'restore', 'tiers']);
  }, 60_000);

  test('it goes on where the old brain stopped, and what was purged stays away', async () => {
    await drop(slugs['Purged later']!, '--purge');
    await over(slugs['Edited later']!, `${(await page(slugs['Edited later']!)).trim()}\n\nMy note from after the move.\n`);
    expect(await ok(['sources', 'add', 'mail', '--kind', 'google'])).toContain('Took over mail');
    const kept = JSON.parse(readFileSync(join(dir, 'google', 'mail.json'), 'utf8'));
    expect([kept.config.g_history_days, kept.config.g_token_env, kept.redact_credentials]).toEqual([60, 'FAKE_TOKEN', true]);
    const fetched = mail.fetched.length, lists = [people.lists, events.lists];
    changed();
    const nothing = await sync();
    expect((await gbrain(['doctor', '--only', 'rust_upkeep'])).all).not.toContain('mail: it gets no new');
    expect([nothing.saved, nothing.deleted, nothing.waiting, nothing.errors, mail.fetched.length, people.lists, events.lists]).toEqual([0, 0, 0, {}, fetched, ...lists]);

    TITLES.slice(0, 11).forEach((title, i) => more(`aa${i.toString(16)}`, `The second message of ${title}.`));
    mail.threads.get('aa6')!.messages[0]!.labelIds = ['INBOX'];
    mail.threads.get('aa8')!.messages.forEach(m => { m.labelIds = ['TRASH']; });
    addThread(mail, 'ab1', Date.now(), 'A new thread.', 'New');
    changed(...TITLES.slice(0, 11).map((_, i) => `aa${i.toString(16)}`), 'ab1');
    people.changed = [contact('c1', 'Bob Sample', 'bob@example.com'), contact('c2', 'Carol Sample', 'carol@example.com'), contact('c3', 'Dora Example', 'new@example.com'),
      // Gus and Fay are one contact now, under the ID of the one whose page was purged before the move.
      { ...contact('c5', 'Fay Example', 'fay@example.org'), metadata: { previousResourceNames: ['people/c6'] } }, { resourceName: 'people/c6', metadata: { deleted: true } }];
    people.all = people.all.filter(c => c.resourceName !== 'people/c6');
    events.changed = [event('e1', 'Tea', Date.now() + 5 * DAY), { id: 'e2', status: 'cancelled' }];
    const ran = await sync();
    expect([ran.saved, ran.deleted, ran.waiting, ran.errors, ran.failing], JSON.stringify(ran)).toEqual([11, 3, 0, {}, []]);
    expect(ran.notes).toEqual(['What was purged stays out, though Google still has it.']);
    for (const title of ['Purged', 'Purged long ago', 'Purged later', 'Trashed later', 'Dora Example', 'Fay Example', 'Gus Example', 'Lunch']) expect([title, await there(slugs[title]!)]).toEqual([title, false]);
    for (const title of ['Kettle', 'Noted', 'Deleted', 'Trashed', 'Edited later', 'Private', 'Deleted noted']) {
      const text = await page(slugs[title]!);
      expect([title, times(text, `The first message of ${title}.`), times(text, `The second message of ${title}.`), times(text, 'My note'), times(text, 'visibility: private'), times(text, 'gbrain:own')]).toEqual([title, 1, 1, Number(['Noted', 'Edited later', 'Trashed', 'Deleted noted'].includes(title)), Number(['Private', 'Trashed', 'Deleted noted'].includes(title)), text.includes('My note') ? times(text, 'gbrain:own') : 0]);
    }
    const surprise = await page(slugs['Deleted noted']!);
    expect([times(surprise, 'Olga plans a surprise'), times(surprise, 'surprise')], surprise).toEqual([1, 2]);
    const kettle = await page(slugs.Kettle!);
    expect([kettle.includes('482913'), kettle.includes('[redacted:otp]')]).toEqual([false, true]);
    expect([times(await page(slugs['Bob Example']!), 'Bob Sample') > 0, times(await page(slugs['Carol Example']!), 'Carol likes kettles.')]).toEqual([true, 1]);
    const list = await ok(['list', '--source', 'mail', '--limit', '50']);
    expect([times(list, '\temail\t'), times(list, '\tperson\t'), times(list, '\tmeeting\t')], list).toEqual([9, 2, 1]);
  }, 120_000);

  test('a complete list, a page that comes back and a lost file of items bring nothing back that was purged', async () => {
    mail.threads.get('aa8')!.messages.forEach(m => { m.labelIds = ['INBOX']; });
    changed('aa8');
    expect((await sync()).saved).toBe(1);
    expect(times(await page(slugs['Trashed later']!), 'message of Trashed later.')).toBe(2);
    rmSync(join(dir, 'google', 'mail.items'));
    expect((await gbrain(['sync', '--source', 'mail', '--no-embed', '--full'])).code).toBe(0);
    for (const title of ['Purged', 'Purged long ago', 'Purged later', 'Dora Example', 'Fay Example']) expect([title, await there(slugs[title]!)]).toEqual([title, false]);
    expect(times(await page(slugs.Noted!), 'My note from before the move.')).toBe(1);
    // Of a page that was deleted before the move only the list of items said that it was private.
    rmSync(join(dir, 'google', 'mail.items'));
    more('aab', 'The second message of Deleted late.');
    more('aad', 'The second message of Deleted dated.');
    changed('aab', 'aad');
    people.all.push(contact('c4', 'Erin Example', 'erin@example.com'));
    await sync();
    const late = await page(slugs['Deleted late']!);
    expect(['The second message of Deleted late.', 'My note on a deleted page.', 'visibility: private'].map(t => times(late, t))).toEqual([1, 1, 1]);
    const dated = await page(slugs['Deleted dated']!);
    expect(['The second message of Deleted dated.', 'Olga plans a surprise', 'visibility: private'].map(t => times(dated, t)), dated).toEqual([1, 1, 1]);
    // One that somebody changed, deleted and restored is his, and one that was new here is purged.
    await over(slugs.Restored!, `${(await page(slugs.Restored!)).trim()}\n\nMy note on a restored page.\n`);
    await drop(slugs.Restored!);
    more('aac', 'The second message of Restored.');
    changed('aac');
    await sync();
    await ok(['restore', slugs.Restored!, '--source', 'mail']);
    await drop(slugs.New = await slugOf('New'), '--purge');
    for (const slug of [slugs['Carol Example']!, await slugOf('Erin Example')]) await drop(slug, '--purge');
  }, 180_000);

  test('the way back takes along what came from Google meanwhile, and the old engine goes on with it', async () => {
    expect(await ok(['engine', 'back'])).toContain('Everything that was saved');
    expect(Object.keys(JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')))).not.toContain('google');
    const noted = await page(slugs.Noted!);
    expect([times(noted, 'The second message of Noted.'), times(noted, 'My note from before the move.')]).toEqual([1, 1]);
    for (const title of ['Kettle', 'Noted']) more(`aa${TITLES.indexOf(title)}`, `The third message of ${title}.`);
    more('ab1', 'Another message of New.');
    more('aac', 'The third message of Restored.');
    changed('aa0', 'aa1', 'aa5', 'ab1', 'aac');
    // These two are purged; others of the same name aren't.
    people.changed = [contact('c2', 'Carol Example', 'carol@example.com'), contact('c4', 'Erin Example', 'erin@example.com'), contact('c8', 'Erin Example', 'another.erin@example.org'), contact('c9', 'Carol Example', 'another.carol@example.org')];
    await ok(['sync', '--source', 'mail', '--no-embed']);
    for (const title of ['Kettle', 'Noted']) {
      const text = await page(slugs[title]!);
      expect([title, ...['first', 'second', 'third'].map(n => times(text, `The ${n} message of ${title}.`)), times(text, 'My note')], text).toEqual([title, 1, 1, 1, Number(title === 'Noted')]);
    }
    for (const title of ['Purged later', 'New']) expect([title, await there(slugs[title]!)]).toEqual([title, false]);
    const restored = await page(slugs.Restored!);
    expect([times(restored, 'My note on a restored page.'), times(restored, 'The third message of Restored.')]).toEqual([1, 1]);
    expect(times(await ok(['list', '--source', 'mail', '--limit', '50']), '\tNew\n')).toBe(0);
    for (const name of ['Carol', 'Erin']) {
      const other = await page(await slugOf(`${name} Example`));
      expect([times(other, `another.${name.toLowerCase()}@example.org`) > 0, times(other, '@example.com'), times(other, 'Carol likes kettles.')], other).toEqual([true, 0, 0]);
    }
  }, 180_000);
});
