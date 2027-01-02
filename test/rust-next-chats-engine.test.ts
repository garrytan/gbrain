/**
 * `gbrain transcripts archive` on the opt-in rust-next engine, with the real program and made-up chats in the folders where agents keep them.
 *
 * 1. Protects: a chat has one page a day that grows with it; what somebody wrote into the page and turns the chat has lost stay; a page somebody deleted
 *    isn't made again; keys in a chat aren't saved; and nobody but the owner reads the chats unless the owner says so.
 * 2. Fails when: a run over the same chats saves again; a changed page is written over; a deleted one comes back; or a member finds a chat.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'chat-')));
const [dir, repo, shut, some] = [join(home, 'b'), join(home, 'team-folder'), join(home, 'shut'), join(home, 'some')];
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, GROK_HOME: _e, CODEX_HOME: _f, HERMES_HOME: _g, CLAUDE_CONFIG_DIR: _h, ...rest } = process.env as Record<string, string>;
const env = { ...rest, GBRAIN_HOME: home, HOME: home, TZ: 'UTC', PATH: rest.PATH! };

async function gbrain(args: string[], stdin = '', more: Record<string, string> = {}) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...env, ...more }, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, all: out + err };
}
const ok = async (args: string[], stdin = '') => { const r = await gbrain(args, stdin); expect(r.code, r.all).toBe(0); return r.out; };
const archive = async (...args: string[]) => JSON.parse(await ok(['transcripts', 'archive', ...args, '--json']));
const old = (...args: string[]) => archive('backfill', '--from', '2026-11-01', '--to', '2026-11-30', ...args);
const page = async (slug: string) => await ok(['get', slug, '--source', 'conversations']);
const over = async (slug: string, text: string) => ok(['put', slug, '--source', 'conversations', '--force'], text);
const drop = async (slug: string, ...how: string[]) => ok(['delete', slug, '--source', 'conversations', '--expected-revision', JSON.parse(await ok(['get', slug, '--source', 'conversations', '--json'])).revision, ...how]);
const there = async (slug: string) => (await gbrain(['get', slug, '--source', 'conversations'])).code === 0;
const day = (made: { days: Array<{ slug: string; status: string }> }, slug: string) => made.days.filter(d => d.slug === slug).map(d => d.status);
const of = (made: { days: Array<{ slug: string; day: string }> }, on: string) => made.days.find(d => d.day === on)!.slug;

type Turn = [at: string, who: 'user' | 'assistant', said: string];
/** A chat as Claude Code keeps it. */
function chat(id: string, turns: Turn[], cwd = '/home/alice-example/work') {
  const folder = join(home, '.claude', 'projects', 'work');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${id}.jsonl`), turns.map(([timestamp, role, content], i) => `${JSON.stringify({ type: role, uuid: `${id}-${timestamp}-${i}`, parentUuid: null, isSidechain: false, sessionId: id, cwd, timestamp, version: '2.1.0', message: { role, content: role === 'user' ? content : [{ type: 'text', text: content }] } })}\n`).join(''));
}
const forget = (id: string) => rmSync(join(home, '.claude', 'projects', 'work', `${id}.jsonl`));
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe.skipIf(!PROGRAM)('chats on the rust-next engine', () => {
  beforeAll(async () => {
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM }));
    for (const at of [repo, shut, some]) {
      mkdirSync(at);
      writeFileSync(join(at, 'kettle.md'), '# Kettle\n\nA kettle\n');
      for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'start']]) expect(Bun.spawnSync(['git', ...args], { cwd: at }).exitCode).toBe(0);
    }
    writeFileSync(join(home, 'sources.json'), JSON.stringify([{ source: 'team', root: repo, branch: 'main' }, { source: 'shut', root: shut, branch: 'main' }, { source: 'some', root: some, branch: 'main' }]));
    expect(await Bun.spawn([PROGRAM, 'create', dir, '--columns', '{"tiny_4":4}', '--sources', join(home, 'sources.json')], { stdout: 'ignore' }).exited).toBe(0);
    const changes = [{ PutSettings: { owner: 'olga' } }, ...['olga', 'alice'].map(m => ({ PutMember: { id: m, email: `${m}@example.com` } })), { PutSource: { id: 'team' } }, { PutSource: { id: 'shut', owner_only: true } }, { PutSource: { id: 'some', readers: ['alice'] } }];
    writeFileSync(join(home, 'changes.jsonl'), changes.map(c => `${JSON.stringify({ change: c })}\n`).join(''));
    writeFileSync(join(home, 'vectors.jsonl'), '');
    expect(await Bun.spawn([PROGRAM, 'load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl')], { stdout: 'ignore' }).exited).toBe(0);
  }, 60_000);
  afterAll(async () => { await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  const one: Turn[] = [['2026-11-09T08:00:00.000Z', 'user', 'How is the quagswick kettle?'], ['2026-11-09T08:01:00.000Z', 'assistant', 'It whistles.'], ['2026-11-10T09:00:00.000Z', 'user', 'And on Tuesday?'], ['2026-11-10T09:01:00.000Z', 'assistant', 'Quiet.']];

  test('a chat has a page a day that grows with it, only the owner reads it, and a second run saves nothing', async () => {
    const secret = `AKIA${'Q7RZ2MNP4KTV8WXB'}`;
    chat(id(1), [...one.slice(0, 1), ['2026-11-09T08:00:30.000Z', 'user', `The key is ${secret}`], ...one.slice(1)]);
    const plan = await old('--dry-run');
    expect([plan.planned, plan.saved, plan.days.length]).toEqual([2, 0, 2]);
    expect((await gbrain(['get', of(plan, '2026-11-09'), '--source', 'conversations'])).code).not.toBe(0);
    expect(await ok(['sources', 'list', '--json'])).not.toContain('conversations');

    const made = await old();
    expect([made.saved, made.failed, made.source_id, made.timezone]).toEqual([2, 0, 'conversations', 'UTC']);
    const [monday, tuesday] = [of(made, '2026-11-09'), of(made, '2026-11-10')];
    const text = await page(monday);
    expect(text).toContain('quagswick kettle');
    expect(text).not.toContain('Tuesday');
    expect(text).not.toContain(secret);
    expect(await page('conversations/days/2026-11-09')).toContain(`[[${monday}]] (claude-code, 3 messages)`);
    const search = async (member?: string) => (await gbrain(['search', 'quagswick', '--match', 'keyword', '--source', 'conversations'], '', member ? { GBRAIN_ENFORCED_MEMBER: member } : {})).all;
    expect(await search()).toContain(monday);
    expect(await search('alice')).not.toContain(monday);

    const again = await old();
    expect([again.saved, again.unchanged]).toEqual([0, 2]);
    chat(id(1), [...one, ['2026-11-10T10:00:00.000Z', 'user', 'It whistles again.']]);
    // The turn with the key is gone from the chat, not from the page.
    const grown = await old();
    expect([day(grown, monday), day(grown, tuesday)]).toEqual([['unchanged'], ['saved']]);
    expect(await page(tuesday)).toContain('It whistles again.');
    expect(await page('conversations/days/2026-11-10')).toContain('3 messages');
    expect((await old()).saved).toBe(0);
  }, 180_000);

  test('links, page names and words stay when a chat is saved and grows, a key and a password right after its label do not', async () => {
    const link = 'https://news.example.com/2026/pa-house-votes-on-the-new-budget';
    const key = ['pa', 'k7QwZr2mXb9TtLc4VhN8sYdJ1fGpRu6EoKa3WiM5xB0'].join('-');
    const turns: Turn[] = [['2026-11-04T08:00:00.000Z', 'user', 'image: postgres:16\nPOSTGRES_PASSWORD: postgres'], ['2026-11-04T08:01:00.000Z', 'assistant', `Read ${link}, then start postgres. The key is ${key}`]];
    chat(id(74), turns);
    const slug = of(await old(), '2026-11-04');
    chat(id(74), [...turns, ['2026-11-04T09:00:00.000Z', 'user', 'The postgres volume is safe.']]);
    const before = await page(slug);
    await old();
    for (const text of [before, await page(slug)]) {
      for (const has of ['image: postgres:16', 'POSTGRES_PASSWORD: <REDACTED:labeled_credential>', `Read ${link}, then start postgres. The key is <REDACTED:voyage>`]) expect(text.split(has).length).toBe(2);
      expect(text).not.toContain(key.slice(3));
    }
    expect(await page(slug)).toContain('The postgres volume is safe.');

    // As an earlier version saved it, the link taken for a key: it comes back, and the last message can have grown in its minute.
    const [, head, body] = /^---\n([^]*?)\n---\n([^]*)$/.exec(await page(slug))!;
    const was = body!.replaceAll(link.slice(link.indexOf('pa-')), '<REDACTED:voyage>').trim();
    await over(slug, `---\n${head!.replace(/body_sha256: \w+/, `body_sha256: ${createHash('sha256').update(was).digest('hex')}`)}\n---\n\n${was}\n`);
    expect(await page(slug)).not.toContain(link);
    chat(id(74), [...turns, ['2026-11-04T09:00:00.000Z', 'user', 'The postgres volume is safe. Thank you.']]);
    expect(day(await old(), slug)).toEqual(['saved']);
    const text = await page(slug);
    for (const has of [link, 'The postgres volume is safe. Thank you.', 'The key is <REDACTED:voyage>']) expect(text.split(has).length).toBe(2);

    // And with the word that one hid in the whole chat.
    const [, top, rest] = /^---\n([^]*?)\n---\n([^]*)$/.exec(text)!;
    const hid = rest!.replaceAll('postgres', '<REDACTED:labeled_credential>').trim();
    await over(slug, `---\n${top!.replace(/body_sha256: \w+/, `body_sha256: ${createHash('sha256').update(hid).digest('hex')}`)}\n---\n\n${hid}\n`);
    expect(await page(slug)).not.toContain('The postgres volume');
    chat(id(74), [...turns, ['2026-11-04T09:00:00.000Z', 'user', 'The postgres volume is safe. Thank you. Bye.']]);
    expect(day(await old(), slug)).toEqual(['saved']);
    for (const has of ['image: postgres:16', 'then start postgres.', 'The postgres volume is safe. Thank you. Bye.', 'POSTGRES_PASSWORD: <REDACTED:labeled_credential>']) expect((await page(slug)).split(has).length).toBe(2);
  }, 180_000);

  test('what somebody wrote into a page stays, and so do turns the chat has lost', async () => {
    chat(id(2), [['2026-11-11T08:00:00.000Z', 'user', 'First thing'], ['2026-11-11T08:01:00.000Z', 'assistant', 'First answer']]);
    const slug = of(await old(), '2026-11-11');
    await over(slug, `${(await page(slug)).trim().replace('type: conversation', 'type: conversation\nmood: good').replace('First answer', 'First answer, which I corrected')}\n\nMy own note.\n`);
    expect(day(await old(), slug)).toEqual(['unchanged']);
    chat(id(2), [['2026-11-11T08:01:00.000Z', 'assistant', 'First answer'], ['2026-11-11T09:00:00.000Z', 'user', 'Later thing']]);
    expect(day(await old(), slug)).toEqual(['saved']);
    for (const has of ['mood: good', 'First thing', 'which I corrected', 'My own note.', 'Later thing']) expect(await page(slug)).toContain(has);
    expect((await page(slug)).split('First answer').length).toBe(2);
    expect(day(await old(), slug)).toEqual(['unchanged']);
    const list = 'conversations/days/2026-11-11';
    await over(list, `${(await page(list)).trim()}\n\nA good day.\n`);
    chat(id(2), [['2026-11-11T09:00:00.000Z', 'user', 'Later thing'], ['2026-11-11T10:00:00.000Z', 'user', 'Last thing']]);
    await old();
    expect(await page(list)).toContain('A good day.');
    expect((await page(list)).split(`[[${slug}]]`).length).toBe(2);
    expect(await page(slug)).toContain('Last thing');
  }, 180_000);

  test('a page that was deleted or purged, or its file, isn\'t made again, however the chat grows', async () => {
    const turns = (n: number, more: Turn[] = []): Turn[] => [['2026-11-12T08:00:00.000Z', 'user', `Chat ${n}`], ...more];
    for (const n of [3, 4, 5, 10]) chat(id(n), turns(n));
    const made = await old();
    const slug = (n: number) => made.days.filter((d: { day: string }) => d.day === '2026-11-12').map((d: { slug: string }) => d.slug).find((s: string) => texts.get(s)!.includes(`Chat ${n}`))!;
    const texts = new Map<string, string>();
    for (const d of made.days) if (d.day === '2026-11-12') texts.set(d.slug, await page(d.slug));
    await drop(slug(3));
    await drop(slug(10), '--purge');
    // Or its file, in Git.
    await ok(['sync', '--source', 'conversations']);
    for (const args of [['rm', '-q', `${slug(4)}.md`], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'gone']]) expect(Bun.spawnSync(['git', ...args], { cwd: join(dir, 'files', 'conversations') }).exitCode).toBe(0);
    await ok(['sync', '--source', 'conversations']);
    for (const n of [3, 4, 5, 10]) chat(id(n), turns(n, [['2026-11-12T09:00:00.000Z', 'user', `More ${n}`]]));
    for (let i = 0; i < 2; i++) {
      const after = await old();
      expect([day(after, slug(3)), day(after, slug(4)), day(after, slug(10)), day(after, slug(5))]).toEqual([['deleted'], ['deleted'], ['deleted'], [i ? 'unchanged' : 'saved']]);
      expect([await there(slug(3)), await there(slug(4)), await there(slug(10)), await there(slug(5))]).toEqual([false, false, false, true]);
    }
  }, 180_000);

  test('a long chat goes over several pages, also when somebody changed the first', async () => {
    const turns = (n: number): Turn[] => Array.from({ length: n }, (_, i) => [`2026-11-13T08:${String(i).padStart(2, '0')}:00.000Z`, i % 2 ? 'assistant' : 'user', `Turn number ${i}. ${'word '.repeat(4000)}`]);
    chat(id(6), turns(4));
    const slug = of(await old(), '2026-11-13');
    const pagesOf = async () => {
      for (const all: string[] = []; ;) {
        const next = await gbrain(['get', all.length ? `${slug}-p${all.length + 1}` : slug, '--source', 'conversations']);
        if (next.code !== 0) return all;
        all.push(next.out);
      }
    };
    const before = await pagesOf();
    chat(id(6), turns(8));
    expect(day(await old(), slug)).toEqual(['saved']);
    const more = await pagesOf();
    expect(more.length).toBeGreaterThan(before.length);
    for (let i = 0; i < 8; i++) expect(more.join('\n')).toContain(`Turn number ${i}.`);
    expect(day(await old(), slug)).toEqual(['unchanged']);
    await over(slug, `${more[0]!.trim()}\n\nMy own note.\n`);
    chat(id(6), turns(13));
    expect(day(await old(), slug)).toEqual(['saved']);
    const last = await pagesOf();
    expect(last[0]).toContain('My own note.');
    for (let i = 0; i < 13; i++) expect(last.join('\n')).toContain(`Turn number ${i}.`);
    expect(day(await old(), slug)).toEqual(['unchanged']);
    await drop(`${slug}-p2`);
    chat(id(6), turns(15));
    expect(day(await old(), slug)).toEqual(['deleted']);
    forget(id(6));
  }, 240_000);

  test('a chat that somebody marked private stays private on the pages it grows onto', async () => {
    const turns = (n: number): Turn[] => Array.from({ length: n }, (_, i) => [`2026-11-16T08:${String(i).padStart(2, '0')}:00.000Z`, i % 2 ? 'assistant' : 'user', `Turn number ${i}. ${'word '.repeat(4000)}`]);
    for (const [n, note] of [[21, ''], [22, '\n\nMy own note.']] as const) {
      chat(id(n), turns(2));
      const slug = of(await old(), '2026-11-16');
      await over(slug, `${(await page(slug)).trim().replace('type: conversation', 'type: conversation\nvisibility: private')}${note}\n`);
      chat(id(n), turns(12));
      expect(day(await old(), slug)).toEqual(['saved']);
      for (const part of ['', '-p2', '-p3']) expect(await page(`${slug}${part}`)).toMatch(/^visibility: private$/m);
      forget(id(n));
      await drop(slug);
    }
  }, 240_000);

  test('what a page hides or what its chat has lost stays as it is when the chat is cut short', async () => {
    const secret = ['Zq7', 'vexil', 'Trombone', '41'].join('-');
    chat(id(23), [['2026-11-17T08:00:00.000Z', 'user', 'password:'], ['2026-11-18T08:00:00.000Z', 'user', secret], ['2026-11-18T08:01:00.000Z', 'assistant', 'A long answer, to the end']]);
    const slug = of(await old(), '2026-11-18');
    expect(await page(slug)).not.toContain(secret);
    chat(id(23), [['2026-11-18T08:00:00.000Z', 'user', secret], ['2026-11-18T08:01:00.000Z', 'assistant', 'A long'], ['2026-11-18T09:00:00.000Z', 'user', 'Going on']]);
    expect(day(await old(), slug)).toEqual(['saved']);
    const text = await page(slug);
    for (const has of ['A long answer, to the end', 'Going on']) expect(text).toContain(has);
    expect(text).not.toContain(secret);
    forget(id(23));
  }, 120_000);

  test('a turn cut off after something hidden stays, and something hidden only later goes from the page', async () => {
    const key = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
    chat(id(25), [['2026-11-20T08:00:00.000Z', 'user', `The key ${key} opens the shed`], ['2026-11-20T08:01:00.000Z', 'assistant', 'Fine']]);
    const slug = of(await old(), '2026-11-20');
    expect(await page(slug)).toContain('opens the shed');
    chat(id(25), [['2026-11-20T08:00:00.000Z', 'user', `The key ${key}`], ['2026-11-20T08:01:00.000Z', 'assistant', 'Fine'], ['2026-11-20T08:02:00.000Z', 'user', 'More']]);
    expect(day(await old(), slug)).toEqual(['saved']);
    const text = await page(slug);
    for (const has of ['opens the shed', 'More']) expect(text).toContain(has);
    expect(text).not.toContain(key);
    forget(id(25));
    const word = 'Vq8-tromble-Kestrel-57';
    chat(id(26), [['2026-11-20T09:00:00.000Z', 'user', `Is ${word} any good?`]]);
    const later = (await old()).days.find((d: { slug: string; status: string }) => d.status === 'saved').slug;
    expect(await page(later)).toContain(word);
    chat(id(26), [['2026-11-20T09:00:00.000Z', 'user', `Is ${word} any good?`], ['2026-11-20T09:01:00.000Z', 'user', `password: ${word}`]]);
    expect(day(await old(), later)).toEqual(['saved']);
    expect(await page(later)).not.toContain(word);
    forget(id(26));
  }, 120_000);

  test('a login with the shape of an address stays hidden as the chat goes on', async () => {
    const login = `Quag${'whistle7'}@harbour.example`;
    const first: Turn = ['2026-11-23T08:00:00.000Z', 'user', `The mail server's password is ${login}`];
    const second: Turn[] = [['2026-11-24T08:00:00.000Z', 'user', `Try ${login} again`], ['2026-11-24T08:01:00.000Z', 'assistant', 'Write to charlie@widget-co.example about it.']];
    chat(id(28), [first, ...second]);
    const made = await old();
    const texts = async () => (await Promise.all(['2026-11-23', '2026-11-24', '2026-11-25'].map(async on => (await gbrain(['get', `${of(made, '2026-11-24').replace('2026-11-24', on)}`, '--source', 'conversations'])).out))).join('\n');
    expect(await texts()).not.toContain(login);
    expect(await texts()).toContain('charlie@widget-co.example');
    chat(id(28), [...second, ['2026-11-25T08:00:00.000Z', 'user', `Does ${login} work now?`]]);
    const later = await old();
    expect(day(later, of(later, '2026-11-25'))).toEqual(['saved']);
    expect(await page(of(later, '2026-11-25'))).toContain('work now?');
    expect(await page(of(later, '2026-11-25'))).not.toContain(login);
    expect(await texts()).not.toContain(login);

    // What is recorded of it says neither the login nor an address, and a chat whose record can't be read isn't saved.
    const folder = join(dir, 'chats.redacted');
    const file = join(folder, readdirSync(folder).find(name => readFileSync(join(folder, name), 'utf8').includes('"logins":[{'))!);
    const record = readFileSync(file, 'utf8');
    for (const word of [login, login.split('@')[0]!, 'harbour', 'charlie']) expect(record).not.toContain(word);
    expect(statSync(file).mode & 0o077).toBe(0);
    const more: Turn[] = [...second, ['2026-11-25T08:00:00.000Z', 'user', `Does ${login} work now?`], ['2026-11-26T08:00:00.000Z', 'user', `And ${login} today? Ask dana@widget-co.example.`]];
    chat(id(28), more);
    writeFileSync(file, record.slice(0, -20));
    const failed = await gbrain(['transcripts', 'archive', 'backfill', '--from', '2026-11-01', '--to', '2026-11-30', '--json']);
    expect([failed.code, JSON.parse(failed.out).days.filter((d: { status: string }) => d.status === 'failed').length]).toEqual([1, 1]);
    expect((await gbrain(['search', 'today', '--match', 'keyword', '--source', 'conversations'])).all).not.toContain(login);

    // Saved before there were records: which address it was can't be told any more, so none is shown that no page shows.
    rmSync(file);
    const last = of(await old(), '2026-11-26');
    expect(await page(last)).toContain('today?');
    expect(await page(last)).not.toContain(login);
    writeFileSync(file, record);
    expect(day(await old(), last)).toEqual(['unchanged']);
    forget(id(28));
  }, 120_000);

  test('a restore in the place of the brain goes on with its chats as they are now', async () => {
    chat(id(41), [['2026-11-15T08:00:00.000Z', 'user', 'The ferry leaves at nine.']]);
    const stays = of(await old(), '2026-11-15');
    await ok(['engine', 'backup']);
    chat(id(42), [['2026-11-16T08:00:00.000Z', 'user', 'The ferry leaves at ten.']]);
    chat(id(43), [['2026-11-17T08:00:00.000Z', 'user', 'The ferry leaves at noon.']]);
    const made = await old(), [purged, later] = [of(made, '2026-11-16'), of(made, '2026-11-17')];
    await drop(purged, '--purge');
    await ok(['transcripts', 'archive', 'off']);
    await ok(['engine', 'restore', dir, '--from', `${dir}-backups`, '--replace']);
    expect((await archive('status')).enabled).toBe(false);
    await ok(['transcripts', 'archive', 'on']);
    const again = await old();
    expect([day(again, stays), day(again, purged), await there(purged)]).toEqual([['unchanged'], ['deleted'], false]);
    expect(await page(later)).toContain('at noon');
    for (const n of [41, 42, 43]) forget(id(n));
  }, 120_000);

  test('a note below a turn is no lost turn, so the addresses of a chat that has lost one later stay readable', async () => {
    const login = `Bram${'whistle8'}@harbour.example`;
    const first: Turn = ['2026-11-27T08:00:00.000Z', 'user', 'How is the harbour?'];
    chat(id(29), [first]);
    const slug = of(await old(), '2026-11-27');
    await over(slug, `${(await page(slug)).trim()}\n\nMy own note.\n`);
    const second: Turn[] = [['2026-11-28T08:00:00.000Z', 'user', `The mail server's password is ${login}`], ['2026-11-28T08:01:00.000Z', 'user', `Try ${login} again`]];
    chat(id(29), [first, ...second]);
    await old();
    chat(id(29), [second[1]!, ['2026-11-29T08:00:00.000Z', 'user', `${login} fails, so ask erin@widget-co.example.`]]);
    const text = await page(of(await old(), '2026-11-29'));
    expect(text).toContain('erin@widget-co.example');
    expect(text).not.toContain(login);
    forget(id(29));
  }, 120_000);

  test('a login that the second page of a day hides stays hidden, whatever the first one says of it or whether it is there', async () => {
    const login = `Trill${'whistle9'}@harbour.example`;
    const long = (n: number): Turn => [`2026-11-15T08:0${n}:00.000Z`, 'user', `Part ${n} ${'of the long day '.repeat(1500)}`];
    const file = () => { const folder = join(dir, 'chats.redacted'); return join(folder, readdirSync(folder).find(name => readFileSync(join(folder, name), 'utf8').includes('"logins":[{'))!); };
    chat(id(30), [long(1), long(2), ['2026-11-15T08:09:00.000Z', 'user', `The mail server's password is ${login}`]]);
    const slug = of(await old(), '2026-11-15');
    expect(await page(`${slug}-p2`)).toContain('REDACTED');
    // As a moved brain has them: only this engine writes how many pages there are.
    await over(slug, (await page(slug)).replace(/^ +parts: \d+\n/m, ''));
    expect(await page(slug)).not.toMatch(/^ +parts: /m);
    rmSync(file());
    chat(id(30), [long(1), ['2026-11-16T08:00:00.000Z', 'user', `Does ${login} work?`]]);
    const next = await page(of(await old(), '2026-11-16'));
    expect(next).toContain('work?');
    expect(next).not.toContain(login);

    await drop(slug, '--purge');
    for (const name of readdirSync(join(dir, 'chats.redacted'))) rmSync(join(dir, 'chats.redacted', name));
    chat(id(30), [['2026-11-17T08:00:00.000Z', 'user', `Is ${login} new?`]]);
    const last = await page(of(await old(), '2026-11-17'));
    expect(last).toContain('new?');
    expect(last).not.toContain(login);
    forget(id(30));
  }, 180_000);

  test('a source with a day in its name keeps the days of a chat apart', async () => {
    await ok(['transcripts', 'archive', 'on', '--source', 'chats-2026-11-22']);
    chat(id(27), [['2026-11-21T08:00:00.000Z', 'user', 'The first day']]);
    const slug = of(await old(), '2026-11-21');
    await ok(['delete', slug, '--source', 'chats-2026-11-22', '--expected-revision', JSON.parse(await ok(['get', slug, '--source', 'chats-2026-11-22', '--json'])).revision, '--purge']);
    chat(id(27), [['2026-11-21T08:00:00.000Z', 'user', 'The first day'], ['2026-11-22T08:00:00.000Z', 'user', 'The second day']]);
    const made = await old();
    expect([day(made, slug), day(made, of(made, '2026-11-22'))]).toEqual([['deleted'], ['saved']]);
    forget(id(27));
    await ok(['transcripts', 'archive', 'on', '--source', 'conversations']);
  }, 120_000);

  test('a purged chat isn\'t made again when its day\'s list is gone as well', async () => {
    chat(id(24), [['2026-11-19T08:00:00.000Z', 'user', 'To be purged']]);
    const slug = of(await old(), '2026-11-19');
    await drop('conversations/days/2026-11-19', '--purge');
    await drop(slug, '--purge');
    for (let i = 0; i < 2; i++) expect(day(await old(), slug)).toEqual(['deleted']);
    expect([await there(slug), await there('conversations/days/2026-11-19')]).toEqual([false, false]);
    forget(id(24));
  }, 120_000);

  test('a chat that doesn\'t say when each turn was is left out, and the run says so', async () => {
    const folder = join(home, '.grok', 'sessions', 'work', '019f1111-2222-7333-8444-555566667777');
    mkdirSync(folder, { recursive: true });
    const at = '2026-11-15T11:00:00.000000Z';
    writeFileSync(join(folder, 'summary.json'), JSON.stringify({ info: { id: 'grok-example', cwd: '/home/alice-example/work' }, created_at: at, updated_at: at, last_active_at: at, chat_format_version: 1 }));
    writeFileSync(join(folder, 'chat_history.jsonl'), `${JSON.stringify({ type: 'user', content: [{ type: 'text', text: 'Question one' }] })}\n`);
    const made = await old();
    expect([made.days.filter((d: { harness: string }) => d.harness === 'grok'), made.failed, made.info.join(' ')]).toEqual([[], 0, expect.stringContaining('1 chats don\'t say when')]);
    rmSync(folder, { recursive: true });
  }, 60_000);

  test('a run saves the last days, says so, and can be turned off', async () => {
    const now = new Date().toISOString();
    chat(id(7), [[now, 'user', 'Just now']]);
    const done = await archive('run');
    expect([done.saved, done.failed]).toEqual([1, 0]);
    const is = await archive('status');
    expect([is.enabled, is.last.saved, is.last.failed, is.last.to]).toEqual([true, 1, 0, now.slice(0, 10)]);
    expect(await ok(['transcripts', 'archive', 'status'])).toContain('claude');
    await ok(['transcripts', 'archive', 'off']);
    const off = await gbrain(['transcripts', 'archive', 'run']);
    expect([off.code === 0, off.err]).toEqual([false, expect.stringContaining('archive on')]);
    for (const [args, says] of [[['backfill'], '--from'], [['backfill', '--from', 'monday'], '--from'], [['adopt-legacy'], 'adopt-legacy'], [['run', '--max-bytes', 'lots'], '--max-bytes'], [['run', '--from', '2026-11-01'], '--from']] as Array<[string[], string]>) {
      const said = await gbrain(['transcripts', 'archive', ...args]);
      expect([said.code === 0, said.err]).toEqual([false, expect.stringContaining(says)]);
    }
    expect((await gbrain(['transcripts', 'archive', 'on'], '', { GBRAIN_ENFORCED_MEMBER: 'alice' })).code).not.toBe(0);
  }, 120_000);

  test('a source that everybody reads takes no chat that took place in the folder of one they don\'t', async () => {
    chat(id(8), [['2026-11-14T08:00:00.000Z', 'user', 'About the shut folder']], join(shut, 'below'));
    symlinkSync(shut, join(home, 'by-link'));
    chat(id(11), [['2026-11-14T08:00:00.000Z', 'user', 'Also about the shut folder']], join(home, 'by-link', 'below'));
    // A link in an open folder, to the shut one, whose own path is shorter.
    symlinkSync(shut, join(repo, 'a-link-with-a-long-name'));
    chat(id(12), [['2026-11-14T08:00:00.000Z', 'user', 'And this about the shut folder']], join(repo, 'a-link-with-a-long-name'));
    chat(id(9), [['2026-11-14T08:00:00.000Z', 'user', 'About the kettle']]);
    await ok(['transcripts', 'archive', 'on', '--source', 'team']);
    const made = await archive('backfill', '--from', '2026-11-14', '--to', '2026-11-14');
    expect([made.saved, made.failed, made.info.join(' ')]).toEqual([1, 0, expect.stringContaining('3 chats')]);
    expect((await gbrain(['search', 'folder', '--match', 'keyword', '--source', 'team'])).all).not.toContain('shut folder');
    expect(readFileSync(join(dir, 'chats.json'), 'utf8')).toContain('"team"');
    // Nor does one that only some members read.
    await ok(['transcripts', 'archive', 'on', '--source', 'some']);
    const few = await archive('backfill', '--from', '2026-11-14', '--to', '2026-11-14');
    expect([few.saved, few.failed, few.info.join(' ')]).toEqual([1, 0, expect.stringContaining('3 chats')]);
  }, 60_000);
});
