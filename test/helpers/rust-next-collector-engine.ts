/**
 * Collectors on the opt-in rust-next engine, with the real program.
 *
 * 1. Protects: what every collector store promises; what somebody wrote on a page, its dated entries and private mark stay, once; text that is added
 *    once whatever happens; a page that somebody purged isn't made again; how far was read never stands before what was saved, in a backup neither.
 * 2. Fails when: an unchanged page is saved again; own text is lost, doubled or written over; a page of the user's own is taken; or a lost list of the
 *    items makes second pages.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ask, rustNextConfig } from '../../src/cli/rust-next/client.ts';
import { collectorLockName, RustCollectorStore } from '../../src/cli/rust-next/collector-store.ts';
import { runRustNextLinks } from '../../src/cli/rust-next/links.ts';
import { runRustNextCommand } from '../../src/cli/rust-next/save.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { CollectorAddition, CollectorSource } from '../../src/core/connectors/saving.ts';
import { acquirePageLock } from '../../src/core/page-lock.ts';
import { collectorStoreContract, pageOf } from './collector-store-contract.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');

describe.skipIf(!PROGRAM)('collectors on the rust-next engine', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'coll-')));
  const dir = join(home, 'b');
  const config = { engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM } as unknown as GBrainConfig;
  const files = join(dir, 'collectors');
  const program = async (...args: string[]) => {
    const p = Bun.spawn([PROGRAM, ...args], { stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(code, out + err).toBe(0);
    return out;
  };
  beforeAll(async () => {
    mkdirSync(join(home, 'team'));
    writeFileSync(join(home, 'team', 'kettle.md'), '# Kettle\n\nA kettle\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'start']]) expect(Bun.spawnSync(['git', ...args], { cwd: join(home, 'team') }).exitCode).toBe(0);
    writeFileSync(join(home, 'sources.json'), JSON.stringify([{ source: 'team', root: join(home, 'team'), branch: 'main' }]));
    await program('create', dir, '--columns', '{"tiny_4":4}', '--sources', join(home, 'sources.json'));
    writeFileSync(join(home, 'changes.jsonl'), [{ PutSettings: { owner: 'olga' } }, { PutSource: { id: 'team' } }, ...['olga', 'alice'].map(m => ({ PutMember: { id: m, email: `${m}@example.com` } }))].map(c => `${JSON.stringify({ change: c })}\n`).join(''));
    writeFileSync(join(home, 'vectors.jsonl'), '');
    await program('load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl'));
  }, 60_000);
  afterAll(async () => { await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  /** What the owner does himself. */
  const mine = (source: CollectorSource, command: string, params: Record<string, unknown>) =>
    runRustNextCommand(config, { local: true }, { program: 'gbrain', source: source.id }, command, { ...params, source_id: source.id }) as Promise<{ content: string; revision: string }>;
  const get = (source: CollectorSource, slug: string) => mine(source, 'get_page', { slug, include_content: true });
  const edit = async (source: CollectorSource, slug: string, to: (text: string) => string) => {
    const { content, revision } = await get(source, slug);
    await mine(source, 'put_page', { slug, expected_revision: revision, content: to(content) });
  };
  const pages = async (source: CollectorSource): Promise<Record<string, string>> => {
    const { answer } = await runRustNextLinks(config, { local: true }, 'list_pages', { source_id: source.id, limit: 100 }, 'cli' as never);
    return Object.fromEntries(await Promise.all((answer as Array<{ slug: string }>).map(async ({ slug }) => [slug, (await get(source, slug)).content])));
  };
  /** Renames its file, as in an editor, and has the brain follow. */
  const rename = async (source: CollectorSource, from: string, to: string) => {
    for (const end = Date.now() + 10_000; !Bun.spawnSync(['git', 'ls-tree', 'HEAD', `${from}.md`], { cwd: join(dir, 'files', source.id) }).stdout.length && Date.now() < end;) await Bun.sleep(20);
    for (const args of [['mv', `${from}.md`, `${to}.md`], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'rename']]) {
      const { exitCode, stderr } = Bun.spawnSync(['git', ...args], { cwd: join(dir, 'files', source.id) });
      expect(exitCode, stderr.toString()).toBe(0);
    }
    await ask(rustNextConfig(config), { op: 'sync', source: source.id, pull: false });
  };
  const removeForGood = async (source: CollectorSource, slug: string) => { await mine(source, 'delete_page', { slug, purge: true, expected_revision: (await get(source, slug)).revision }); };
  const loseLock = async (source: CollectorSource) => {
    // Somebody else's, of a process that is gone again.
    for (const name of readdirSync(files).filter(name => name.endsWith('.lock'))) {
      writeFileSync(join(files, name), `1\n${new Date(0).toISOString()}\nsomebody-else\n`);
      utimesSync(join(files, name), 1, 1);
    }
  };

  collectorStoreContract('rust-next', () => ({
    store: async () => new RustCollectorStore(config),
    pages,
    removeForGood: (source, _item, slug) => removeForGood(source, slug),
    removeSource: async source => { for (const end of ['json', 'state', 'items']) rmSync(join(files, `${source.id}.${end}`)); },
    loseLock,
    edit,
  }));

  let accounts = 0;
  let store: RustCollectorStore;
  let source: CollectorSource;
  beforeEach(async () => {
    store = new RustCollectorStore(config);
    source = await store.openSource({ account: { service: 'front', id: `team-${++accounts}` }, ownerOnly: true });
  });
  const times = (text: string, part: string) => text.split(part).length - 1;
  const save = (to: (page: string) => string, item = '1') => store.withAccount(source, async run => {
    const before = await run.page(item);
    expect((await run.savePage(pageOf(item, '', { markdown: to(before!) }))).status).toMatch(/saved|unchanged/);
  });
  const update = (n: number) => save(page => `${page.trimEnd()}\n\nUpdate ${n}.\n`);

  test('a note the owner wrote is there once, however often its page is read, added to and saved', async () => {
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'First line.\n\nSecond line.')); });
    await edit(source, 'posts/1', text => text.replace('First line.', 'First line.\n\nMy own remark.\n\nIt has two parts.').replace(/^type:.*\n/m, line => `${line}mine: kept\n`));
    await store.withAccount(source, async run => {
      const given = (await run.page('1'))!;
      expect(given).toContain('First line.\n\nSecond line.');
      expect(given).not.toContain('remark');
    });
    for (const n of [1, 2, 3]) {
      await update(n);
      expect((await store.withAccount(source, async run => { await run.savePage(pageOf('1', '', { markdown: (await run.page('1'))! })); }))).toMatchObject({ saved: 0, unchanged: 1 });
    }
    await edit(source, 'posts/1', text => text.replace('Second line.', 'Second line.\n\nAnother remark.').replace(/^title:.*$/m, 'title: My own title'));
    await mine(source, 'add_timeline_entry', { slug: 'posts/1', date: '2026-11-02', summary: 'A dated entry' });
    for (const n of [4, 5]) await update(n);
    const text = (await get(source, 'posts/1')).content;
    for (const part of ['First line.', 'Second line.', 'My own remark.', 'It has two parts.', 'Another remark.', 'My own title', 'Update 1.', 'Update 5.', '## Notes added to this page', 'A dated entry', 'visibility: private', 'mine: kept']) expect([part, times(text, part)]).toEqual([part, 1]);
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'All new.')); });
    const now = (await get(source, 'posts/1')).content;
    for (const [part, n] of [['All new.', 1], ['First line.', 0], ['My own remark.', 1], ['Another remark.', 1], ['My own title', 1], ['A dated entry', 1]] as const) expect([part, times(now, part)]).toEqual([part, n]);
  }, 60_000);

  test('what the owner changes back stays so, and a run that broke off before it saved takes nothing for the owner\'s', async () => {
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.')); });
    // It noted what it was going to write, and then the computer went off.
    const noted = readFileSync(join(files, `${source.id}.items`), 'utf8');
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'Two.')); });
    const all = readFileSync(join(files, `${source.id}.items`), 'utf8');
    await edit(source, 'posts/1', text => text.replace('Two.', 'One.'));
    expect(all.length).toBeGreaterThan(noted.length);
    await store.withAccount(source, async run => { expect((await run.savePage(pageOf('1', 'Three.'))).status).toBe('saved'); });
    const text = (await get(source, 'posts/1')).content;
    expect([times(text, 'One.'), times(text, 'Two.'), times(text, 'Three.')]).toEqual([1, 0, 1]);
    await update(1);
    await edit(source, 'posts/1', text => `${text.replace('Update 1.', 'Two.').trimEnd()}\n\nMine.\n`);
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'Four.')); });
    const last = (await get(source, 'posts/1')).content;
    expect(['Two.', 'Mine.', 'Three.', 'Four.'].map(part => times(last, part))).toEqual([1, 1, 0, 1]);
  });

  test('facts on the page, other line ends and a private mark double nothing and stay', async () => {
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', '## Facts\n\nIt rained.', { private: false })); });
    await mine(source, 'add_fact', { entity: 'posts/1', claim: 'Alice likes tea.' }).catch(() => edit(source, 'posts/1', text => `${text.trimEnd()}\n\nAlice likes tea.\n`));
    await edit(source, 'posts/1', text => text.replace(/^type:.*\n/m, line => `${line}visibility: private\n`));
    for (const _ of [1, 2]) await save(page => page.replace(/^(---[^]*?\n---\n)([^]*)$/, (_all, header, body) => header + body.trimEnd().replaceAll('\n', '\r\n')));
    for (const n of [1, 2]) await update(n);
    const text = (await get(source, 'posts/1')).content;
    for (const part of ['It rained.', 'Alice likes tea.', 'Update 1.', 'Update 2.', 'visibility: private']) expect([part, times(text, part)]).toEqual([part, 1]);
  });

  test('a page of somebody\'s own is left alone, also when it names the item, and one that was moved is still the item\'s', async () => {
    await mine(source, 'put_page', { slug: 'posts/1', content: '---\ntype: note\ntitle: Mine\n---\n\nMy own page.\n' });
    await mine(source, 'put_page', { slug: 'notes/about-2', content: '---\ntype: note\ntitle: About two\ncollector_item: "2"\n---\n\nMy notes on two.\n' });
    await store.withAccount(source, async run => {
      expect(await run.savePage(pageOf('1', 'One.'))).toMatchObject({ status: 'refused', code: 'path_taken' });
      expect(await run.savePage(pageOf('2', 'Two.', { private: false }))).toEqual({ status: 'saved', slug: 'posts/2' });
      expect(await run.deletePage('1', 'service_deleted')).toEqual({ status: 'absent' });
    });
    await rename(source, 'posts/2', 'posts/moved');
    await store.withAccount(source, async run => { expect(await run.savePage(pageOf('2', 'Two, edited.', { private: false }))).toEqual({ status: 'saved', slug: 'posts/moved' }); });
    // Without the list of the items the pages say whose they are.
    rmSync(join(files, `${source.id}.items`));
    await store.withAccount(source, async run => {
      expect((await run.savePage(pageOf('2', 'Two, edited.', { private: false }))).status).toBe('unchanged');
      expect((await run.savePage(pageOf('3', 'Three.'))).status).toBe('saved');
      expect((await run.deletePage('2', 'service_deleted')).status).toBe('deleted');
    });
    const left = await pages(source);
    expect(Object.keys(left).sort()).toEqual(['notes/about-2', 'posts/1', 'posts/3']);
    expect(left['posts/1']).toContain('My own page.');
    expect(left['notes/about-2']).toContain('My notes on two.');
  });

  test('a page that was deleted comes back with its item, and one that was purged doesn\'t, wherever it was', async () => {
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.')); await run.savePage(pageOf('2', 'Two.', { private: false })); });
    await mine(source, 'delete_page', { slug: 'posts/1', expected_revision: (await get(source, 'posts/1')).revision });
    await rename(source, 'posts/2', 'posts/moved');
    await removeForGood(source, 'posts/moved');
    rmSync(join(files, `${source.id}.items`));
    await store.withAccount(source, async run => {
      expect(await run.savePage(pageOf('1', 'One.'))).toEqual({ status: 'saved', slug: 'posts/1' });
      expect(await run.savePage(pageOf('2', 'Two, edited.', { path: 'elsewhere/2.md' }))).toEqual({ status: 'removed_by_owner' });
    });
    expect(Object.keys(await pages(source))).toEqual(['posts/1']);
  });

  let additions = 0;
  const day = (text: string, more: Partial<CollectorAddition> = {}): CollectorAddition =>
    ({ item: 'chat/day', path: 'chat/day.md', part: 'chat', private: true, head: '---\ntype: note\ntitle: A chat\n---\n\nA chat.\n\n', text, requestId: `00000000-0000-4000-9000-${String(++additions).padStart(12, '0')}`, ...more });

  test('a day page keeps what is added, what the owner wrote and his private mark, and closes before more is added', async () => {
    await store.withAccount(source, async run => { expect(await run.addText(day('Good morning.\n', { private: false }))).toEqual({ status: 'saved', slug: 'chat/day' }); });
    await edit(source, 'chat/day', text => `${text.trimEnd()}\n\nMy own note.\n`);
    await mine(source, 'add_timeline_entry', { slug: 'chat/day', date: '2026-11-02', summary: 'A dated entry' });
    expect((await get(source, 'chat/day')).content).not.toContain('visibility: private');
    const evening = day('Good evening.\n');
    expect(await store.withAccount(source, async run => {
      expect((await run.addText(evening)).status).toBe('saved');
      expect((await run.addText(evening)).status).toBe('unchanged');
      expect(await run.outcome(evening.requestId)).toBe('committed');
    })).toMatchObject({ saved: 1, unchanged: 1, stopped: null });
    const text = (await get(source, 'chat/day')).content;
    for (const part of ['A chat.', 'Good morning.', 'My own note.', 'Good evening.', 'A dated entry', 'visibility: private']) expect([part, times(text, part)]).toEqual([part, 1]);
    expect(text.indexOf('My own note.')).toBeLessThan(text.indexOf('Good evening.'));
  });

  test('nobody but the owner reads the source, and text the brain turns down leaves the run going', async () => {
    expect(source.ownerOnly).toBe(true);
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'The harbour ledger.', { private: false })); });
    const read = (member: string) => runRustNextCommand(config, { member }, { program: 'chat' }, 'get_page', { slug: 'posts/1', source_id: source.id }).then(page => JSON.stringify(page), String);
    expect(await read('alice')).not.toContain('harbour ledger');
    const result = await store.withAccount(source, async run => {
      for (const markdown of ['No header.', '---\ntype: note\n\nNo end.']) expect(await run.savePage({ item: '9', path: 'posts/9.md', markdown, private: true })).toMatchObject({ status: 'refused', code: 'invalid_page' });
      expect((await run.savePage(pageOf('odd: "1" #\u2028', 'Odd.', { path: 'posts/odd.md' }))).status).toBe('saved');
      expect((await run.savePage(pageOf('odd: "1" #\u2028', 'Odd.', { path: 'posts/odd.md' }))).status).toBe('unchanged');
      await expect(run.addText(day('x', { requestId: 'not-one' }))).rejects.toThrow('UUID');
    });
    expect(result).toMatchObject({ refused: 2, aside: 1, stopped: null });
  });

  test('a page of more than a megabyte is read whole and added to, and calls sent at once go one after the other', async () => {
    const long = Array.from({ length: 45_000 }, (_, n) => `Line ${n} of a very long day.`).join('\n');
    await store.withAccount(source, async run => {
      expect((await run.savePage(pageOf('1', long))).status).toBe('saved');
      const before = (await run.page('1'))!;
      expect(before).toContain(long);
      expect((await run.savePage(pageOf('1', '', { markdown: `${before.trimEnd()}\n\nThe evening.\n` }))).status).toBe('saved');
      expect(await run.page('1')).toContain('The evening.');
      expect((await Promise.all([2, 3, 4].map(n => run.savePage(pageOf(String(n), `Number ${n}.`))))).map(({ status }) => status)).toEqual(Array(3).fill('saved'));
    });
    expect(Object.keys(await pages(source))).toHaveLength(4);
  }, 60_000);

  test('a brain made again from a backup reads again what was saved since, and makes no second page', async () => {
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.')); await run.keep(1); });
    await ask(rustNextConfig(config), { op: 'backup', to: join(home, 'backups') });
    await store.withAccount(source, async run => { await run.savePage(pageOf('2', 'Two.')); await run.keep(2); });
    await store.configure(source, { timezone: 'UTC' });
    expect(existsSync(join(files, `${source.id}.state`))).toBe(true);
    await program('stop', dir);
    await program('restore', dir, '--from', join(home, 'backups'), '--replace');
    const again = (await store.sources('front')).find(({ id }) => id === source.id)!;
    expect(again.settings).toEqual({ timezone: 'UTC' });
    await store.withAccount(again, async run => {
      expect(run.position<number>()).toBe(1);
      expect((await run.savePage(pageOf('1', 'One.'))).status).toBe('unchanged');
      expect(await run.savePage(pageOf('2', 'Two.'))).toEqual({ status: 'saved', slug: 'posts/2' });
    });
    expect(Object.keys(await pages(again)).sort()).toEqual(['posts/1', 'posts/2']);
  }, 60_000);

  test('after a restore nothing that its service said since is taken for the owner\'s', async () => {
    const at = (n: number) => pageOf('1', `State ${n}.`);
    await store.withAccount(source, async run => { await run.savePage(at(0)); });
    await edit(source, 'posts/1', text => `${text.trimEnd()}\n\nMy own remark.\n`);
    await ask(rustNextConfig(config), { op: 'backup', to: join(home, 'backups') });
    for (const n of [1, 2, 3, 4, 5, 6]) await store.withAccount(source, async run => { await run.savePage(at(n)); });
    await program('stop', dir);
    await program('restore', dir, '--from', join(home, 'backups'), '--replace');
    expect((await get(source, 'posts/1')).content).toContain('State 0.');
    await store.withAccount(source, async run => { expect((await run.savePage(at(6))).status).toBe('saved'); });
    const text = (await get(source, 'posts/1')).content;
    expect(['State 6.', 'State 0.', 'My own remark.'].map(part => times(text, part))).toEqual([1, 0, 1]);
  }, 60_000);

  test('a page that was deleted and came back has the owner\'s note once, and nothing old of its service', async () => {
    const offer = (day: string) => store.withAccount(source, async run => { expect((await run.savePage(pageOf('1', `Offer ends ${day}.`))).status).toBe('saved'); });
    await offer('Monday');
    await edit(source, 'posts/1', text => `${text.trimEnd()}\n\nMy own remark.\n`);
    await mine(source, 'delete_page', { slug: 'posts/1', expected_revision: (await get(source, 'posts/1')).revision });
    await mine(source, 'restore_page', { slug: 'posts/1' });
    await offer('Friday');
    const said = async () => { const text = (await get(source, 'posts/1')).content; return ['Monday', 'Friday', 'Sunday', 'My own remark.'].map(part => times(text, part)); };
    expect(await said()).toEqual([0, 1, 0, 1]);
    await store.withAccount(source, async run => { expect((await run.deletePage('1', 'service_deleted')).status).toBe('kept'); });
    expect(await said()).toEqual([0, 0, 0, 1]);
    await offer('Sunday');
    expect(await said()).toEqual([0, 0, 1, 1]);
  }, 60_000);

  test('what the owner put back on a page from an older text of its service stays', async () => {
    const say = (...lines: string[]) => store.withAccount(source, async run => { expect((await run.savePage(pageOf('1', lines.join('\n\n')))).status).toBe('saved'); });
    await say('The frobnitz.', 'It costs 5.');
    const first = (await get(source, 'posts/1')).content;
    await say('The frobnitz.');
    await edit(source, 'posts/1', () => first);
    await say('The frobnitz.', 'It is blue.');
    const text = (await get(source, 'posts/1')).content;
    expect(['The frobnitz.', 'It costs 5.', 'It is blue.'].map(part => times(text, part)), text).toEqual([1, 1, 1]);
    await say('The frobnitz.', 'It is red.');
    const next = (await get(source, 'posts/1')).content;
    expect(['The frobnitz.', 'It costs 5.', 'It is blue.', 'It is red.'].map(part => times(next, part)), next).toEqual([1, 1, 0, 1]);
  }, 60_000);

  test('what the owner put back in the header from an older text of its service stays', async () => {
    const say = (stage: string) => store.withAccount(source, async run => {
      const page = pageOf('1', 'The frobnitz.');
      expect((await run.savePage({ ...page, markdown: page.markdown.replace('---\n', `---\nstage: ${stage}\n`) })).status).toBe('saved');
    });
    await say('planned');
    await say('done');
    await edit(source, 'posts/1', text => text.replace(/^stage: .*$/m, 'stage: planned'));
    await say('paid');
    const text = (await get(source, 'posts/1')).content;
    expect(['stage: paid', 'stage: planned', 'stage: done', 'The frobnitz.'].map(part => times(text, part)), text).toEqual([1, 1, 0, 1]);
  }, 60_000);

  test('a page that was saved without its header and then deleted comes back with its item, and its note stays', async () => {
    const headless = (item: string, note = '') => edit(source, `posts/${item}`, () => `---\ntitle: Post ${item}\n---\n\nText ${item}.${note}\n`);
    await store.withAccount(source, async run => { for (const item of ['1', '2', '3']) await run.savePage(pageOf(item, `Text ${item}.`)); });
    await headless('1');
    await headless('2', '\n\nMy note.');
    await headless('3', '\n\nMy other note.');
    await mine(source, 'delete_page', { slug: 'posts/3', expected_revision: (await get(source, 'posts/3')).revision });
    await store.withAccount(source, async run => { for (const [item, status] of [['1', 'deleted'], ['2', 'kept']] as const) expect((await run.deletePage(item, 'read_empty')).status).toBe(status); });
    await store.withAccount(source, async run => { for (const item of ['1', '2', '3']) expect(await run.savePage(pageOf(item, 'News.'))).toEqual({ status: 'saved', slug: `posts/${item}` }); });
    const left = await pages(source);
    expect(Object.keys(left).sort()).toEqual(['posts/1', 'posts/2', 'posts/3']);
    for (const text of Object.values(left)) expect(times(text, 'News.')).toBe(1);
    expect(['My note.', 'Text 2.'].map(part => times(left['posts/2']!, part))).toEqual([1, 0]);
    expect(['My other note.', 'Text 3.'].map(part => times(left['posts/3']!, part))).toEqual([1, 0]);
  }, 60_000);

  test('a page of his own that the owner puts where he deletes the item\'s stays his while a run goes on', async () => {
    await store.withAccount(source, async run => { for (const item of ['1', '2']) await run.savePage(pageOf(item, `Text ${item}.`, { private: false })); });
    for (const item of ['1', '2']) await edit(source, `posts/${item}`, () => `Text ${item}.\n`);
    await store.withAccount(source, async run => {
      await run.savePage(pageOf('3', 'Text 3.'));
      for (const slug of ['posts/1', 'posts/2']) {
        await mine(source, 'delete_page', { slug, expected_revision: (await get(source, slug)).revision });
        await mine(source, 'put_page', { slug, content: '---\ntype: note\ntitle: Mine\n---\n\nMy own page.\n' });
      }
      expect(await run.savePage(pageOf('1', 'News.'))).toMatchObject({ status: 'refused', code: 'path_taken' });
      expect(await run.deletePage('2', 'service_deleted')).toEqual({ status: 'absent' });
    });
    const left = await pages(source);
    for (const slug of ['posts/1', 'posts/2']) { expect(left[slug]).toContain('My own page.'); expect(left[slug]).not.toMatch(/News|deleted at/); }
  }, 60_000);

  test('a page that was saved without its header is still the item\'s', async () => {
    const day = (n: number, text: string): CollectorAddition => ({ item: 'day', path: 'posts/day.md', head: pageOf('day', '').markdown, text, requestId: `5f0c7a52-6a0e-4b57-9a55-0c0f2b1a7e0${n}`, private: true });
    await store.withAccount(source, async run => {
      for (const item of ['1', '2']) await run.savePage(pageOf(item, `Text ${item}.`, { part: 'all' }));
      await run.addText(day(1, 'At noon.'));
    });
    for (const [slug, text] of [['posts/1', 'Text 1.'], ['posts/2', 'Text 2.'], ['posts/day', 'At noon.']] as const)
      await mine(source, 'put_page', { slug, content: slug === 'posts/2' ? `---\ntitle: Post 2\n---\n\n${text}\n` : `${text}\n\nA note of mine.\n`, expected_revision: (await get(source, slug)).revision, allow_shrink: true });
    expect((await get(source, 'posts/1')).content).not.toContain('collector_item');
    await store.withAccount(source, async run => {
      expect(await run.page('1')).toContain('Text 1.');
      expect(await run.page('1')).not.toContain('A note of mine.');
      expect(await run.savePage(pageOf('1', 'Text 1, and more.', { part: 'all' }))).toEqual({ status: 'saved', slug: 'posts/1' });
      expect(await run.deletePage('2', 'service_deleted')).toEqual({ status: 'deleted', slug: 'posts/2' });
      expect(await run.deletePage('2', 'service_deleted')).toEqual({ status: 'absent' });
      expect(await run.addText(day(2, 'At one.'))).toEqual({ status: 'saved', slug: 'posts/day' });
    });
    const left = await pages(source);
    expect(Object.keys(left).sort()).toEqual(['posts/1', 'posts/day']);
    expect(left['posts/1']).toContain('Text 1, and more.');
    expect(left['posts/1']).toContain('collector_item');
    expect(left['posts/1']!.split('A note of mine.')).toHaveLength(2);
    expect(left['posts/day']).toMatch(/At noon\.[^]*A note of mine\.[^]*At one\./);
  }, 60_000);

  test('a page without its header that somebody purged stays away, and what he puts there himself is his', async () => {
    const withoutHeader = async (slug: string) => {
      const { content, revision } = await get(source, slug);
      await mine(source, 'put_page', { slug, content: content.replace(/^(collector_|ingested_via|source_kind).*\n/gm, ''), expected_revision: revision });
      expect((await get(source, slug)).content).not.toContain('collector_item');
    };
    await store.withAccount(source, async run => {
      for (const item of ['1', '2', '3', '4']) await run.savePage(pageOf(item, `Text ${item}.`, { private: false }));
      await run.savePage(pageOf('5', 'Text 5.', { markdown: '---\ntype: note\ntitle: Five\ningested_via: connector:front\n---\n\nText 5.\n' }));
      expect(await run.savePage(pageOf('6', '', { markdown: '---\ntype: note\ntitle: Six\ningested_via: capture-cli\n---\n\nText 6.\n' }))).toMatchObject({ status: 'refused', code: 'invalid_page' });
    });
    for (const slug of ['posts/1', 'posts/2']) await withoutHeader(slug);
    await edit(source, 'posts/3', text => text.replace(/^ingested_via.*\n/m, ''));
    await store.withAccount(source, async run => { expect(await run.savePage(pageOf('2', 'Text 2, and more.', { private: false }))).toEqual({ status: 'saved', slug: 'posts/2' }); });
    for (const slug of ['posts/1', 'posts/3', 'posts/5']) await removeForGood(source, slug);
    await mine(source, 'put_page', { slug: 'posts/3', content: '---\ntype: note\ntitle: Mine\n---\n\nMy own page.\n' });
    await rename(source, 'posts/4', 'posts/moved');
    await mine(source, 'put_page', { slug: 'posts/4', content: '---\ntype: note\ntitle: Mine\n---\n\nAlso my own.\n' });
    await mine(source, 'put_page', { slug: 'posts/7', content: '---\ntype: note\ntitle: Mine\n---\n\nMy seventh.\n' });
    // A run that broke off had noted the page before the brain had it.
    writeFileSync(join(files, `${source.id}.items`), `${readFileSync(join(files, `${source.id}.items`), 'utf8')}${JSON.stringify({ item: '7', slug: 'posts/7', made: [] })}\n`);
    await store.withAccount(source, async run => {
      for (const item of ['1', '3', '5']) {
        expect(await run.savePage(pageOf(item, 'News.', { private: false }))).toEqual({ status: 'removed_by_owner' });
        expect(await run.deletePage(item, 'service_deleted')).toEqual({ status: 'absent' });
        expect(await run.page(item)).toBeNull();
      }
      expect(await run.savePage(pageOf('7', 'News.', { private: false }))).toMatchObject({ status: 'refused', code: 'path_taken' });
      expect(await run.deletePage('7', 'service_deleted')).toEqual({ status: 'absent' });
      expect(await run.savePage(pageOf('4', 'News.', { private: false }))).toEqual({ status: 'saved', slug: 'posts/moved' });
    });
    const left = await pages(source);
    expect(Object.keys(left).sort()).toEqual(['posts/2', 'posts/3', 'posts/4', 'posts/7', 'posts/moved']);
    for (const [slug, text] of [['posts/3', 'My own page.'], ['posts/4', 'Also my own.'], ['posts/7', 'My seventh.']] as const) {
      expect(left[slug]).toContain(text);
      expect(left[slug]).not.toContain('News.');
    }
  }, 60_000);

  test('a page of his own that the owner put where he had deleted the item\'s stays his, also in Git', async () => {
    await store.withAccount(source, async run => { for (const item of ['1', '2', '4', '3']) await run.savePage(pageOf(item, `Text ${item}.`, { private: false })); });
    const folder = join(dir, 'files', source.id);
    const inGit = async (slug: string, text: string | null) => {
      for (const end = Date.now() + 10_000; !Bun.spawnSync(['git', 'ls-tree', 'HEAD', 'posts/3.md'], { cwd: folder }).stdout.length && Date.now() < end;) await Bun.sleep(20);
      if (text === null) rmSync(join(folder, `${slug}.md`)); else writeFileSync(join(folder, `${slug}.md`), text);
      for (const args of [['add', '-A', 'posts'], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'mine']]) expect(Bun.spawnSync(['git', ...args], { cwd: folder }).exitCode).toBe(0);
      await ask(rustNextConfig(config), { op: 'sync', source: source.id, pull: false });
    };
    const own = '---\ntype: note\ntitle: Mine\n---\n\nMy own page.\n';
    for (const slug of ['posts/1', 'posts/2']) { await inGit(slug, null); await inGit(slug, own); }
    // An agent had saved it without its header, and his own page says the same.
    await mine(source, 'put_page', { slug: 'posts/4', expected_revision: (await get(source, 'posts/4')).revision, content: own });
    for (const end = Date.now() + 10_000; !Bun.spawnSync(['git', 'show', 'HEAD:posts/4.md'], { cwd: folder }).stdout.toString().includes('My own page.') && Date.now() < end;) await Bun.sleep(20);
    await inGit('posts/4', null);
    await inGit('posts/4', own.replace('Mine', 'My own'));
    await mine(source, 'delete_page', { slug: 'posts/3', expected_revision: (await get(source, 'posts/3')).revision });
    await mine(source, 'put_page', { slug: 'posts/3', content: own });
    await store.withAccount(source, async run => {
      for (const item of ['1', '3', '4']) expect(await run.savePage(pageOf(item, 'News.', { private: false }))).toMatchObject({ status: 'refused', code: 'path_taken' });
      for (const item of ['2', '3', '4']) expect(await run.deletePage(item, 'service_deleted')).toEqual({ status: 'absent' });
    });
    const left = await pages(source);
    expect(Object.keys(left).sort()).toEqual(['posts/1', 'posts/2', 'posts/3', 'posts/4']);
    for (const text of Object.values(left)) { expect(text).toContain('My own page.'); expect(text).not.toContain('News.'); }
  }, 60_000);

  const conflicts = async () => (await runRustNextCommand(config, { local: true }, { program: 'gbrain', source: source.id }, 'list_write_conflicts', { source_id: source.id })).conflicts as unknown[];
  const until = async (is: () => unknown) => { for (const end = Date.now() + 10_000; !await is() && Date.now() < end;) await Bun.sleep(20); };
  /** The owner writes in the file of a page and commits it, and `save` comes before the brain has seen that. */
  const inConflict = async (slug: string, from: string, to: string, save: () => Promise<unknown>, has = from) => {
    const folder = join(dir, 'files', source.id), file = join(folder, `${slug}.md`);
    await until(() => Bun.spawnSync(['git', 'show', `HEAD:${slug}.md`], { cwd: folder }).stdout.toString().includes(has));
    writeFileSync(file, readFileSync(file, 'utf8').replace(from, to));
    expect(Bun.spawnSync(['git', '-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qam', 'mine'], { cwd: folder }).exitCode).toBe(0);
    await save();
    await until(async () => (await conflicts()).length);
    expect(await conflicts()).toHaveLength(1);
  };

  test('text that a conflict in Git kept out is not said to be in', async () => {
    const add = (text: string) => day(text, { item: 'day', path: 'posts/day.md', private: false });
    await store.withAccount(source, async run => { expect((await run.addText(add('At noon.'))).status).toBe('saved'); });
    const late = add('At one.');
    await inConflict('posts/day', 'At noon.', 'At noon, as I remember it.', () => store.withAccount(source, async run => { expect((await run.addText(late)).status).toBe('saved'); }));
    for (const isLater of [false, true]) await store.withAccount(source, async run => {
      expect(run.aside()).toEqual([]);
      expect(await run.outcome(late.requestId)).toBe('ended');
      expect(await run.addText(late)).toMatchObject({ status: 'refused', code: 'write_conflict' });
      expect(await run.outcome(late.requestId)).toBe('ended');
      if (isLater) expect(await run.addText({ ...late, requestId: add('').requestId })).toEqual({ status: 'saved', slug: 'posts/day' });
    });
    expect(await conflicts()).toEqual([]);
    expect((await pages(source))['posts/day']).toMatch(/At noon, as I remember it\.[^]*At one\./);
  }, 60_000);

  test('a page that a conflict in Git kept out is asked for again in the next run, and so is a deletion', async () => {
    const price = (n: number) => pageOf('1', `Price ${n}.`, { private: false, part: 'shop' });
    await store.withAccount(source, async run => { await run.savePage(price(30)); });
    await inConflict('posts/1', 'Price 30.', 'Price 30.\nI bought two.', () => store.withAccount(source, async run => { expect((await run.savePage(price(25))).status).toBe('saved'); }));
    expect(await store.withAccount(source, async run => {
      expect(run.aside()).toMatchObject([{ item: '1', part: 'shop', code: 'write_conflict' }]);
      expect((await run.savePage(price(25))).status).toBe('saved');
    })).toMatchObject({ aside: 0 });
    expect(await conflicts()).toEqual([]);
    const text = (await get(source, 'posts/1')).content;
    expect(['Price 30.', 'Price 25.', 'I bought two.'].map(part => times(text, part))).toEqual([0, 1, 1]);

    // What somebody wrote meanwhile keeps the page.
    await store.withAccount(source, async run => { await run.savePage(pageOf('3', 'Price 40.', { private: false })); });
    await inConflict('posts/3', 'Price 40.', 'Price 40.\nI bought one.', () => store.withAccount(source, async run => { expect((await run.deletePage('3', 'service_deleted')).status).toBe('deleted'); }));
    await store.withAccount(source, async run => {
      expect(run.aside()).toMatchObject([{ item: '3' }]);
      expect((await run.deletePage('3', 'service_deleted')).status).toBe('kept');
    });
    const kept = (await get(source, 'posts/3')).content;
    expect(['Price 40.', 'I bought one.'].map(part => times(kept, part)), kept).toEqual([0, 1]);

    // A save of the owner's own waits for him, whatever he said about it.
    await store.withAccount(source, async run => { await run.savePage(pageOf('2', 'Price 30.', { private: false })); });
    await inConflict('posts/2', 'Price 30.', 'Price 31.', async () => {
      const { content, revision } = await get(source, 'posts/2');
      await mine(source, 'put_page', { slug: 'posts/2', expected_revision: revision, content: content.replace('Price 30.', 'Price 32.'), reason: 'From front' });
    });
    await store.withAccount(source, async run => { expect(run.aside()).toEqual([]); });
    expect(await conflicts()).toHaveLength(1);
  }, 60_000);

  test('after many updates beside an edit that wasn\'t committed yet only the note of the owner stays, and no save is held', async () => {
    const folder = join(dir, 'files', source.id), file = join(folder, 'posts/1.md');
    const price = (n: number) => store.withAccount(source, async run => { expect((await run.savePage(pageOf('1', `Price ${n}.`, { private: false }))).status).toBe('saved'); });
    await price(30);
    await until(() => Bun.spawnSync(['git', 'show', 'HEAD:posts/1.md'], { cwd: folder }).stdout.toString().includes('Price 30.'));
    writeFileSync(file, readFileSync(file, 'utf8').replace('Price 30.', 'Price 30.\n\nI bought two.'));
    const items = join(dir, 'collectors', `${source.id}.items`), last = () => JSON.parse(readFileSync(items, 'utf8').trim().split('\n').at(-1)!);
    const updates = [29, 28, 27, 26, 25, 24, 23];
    for (const n of updates) {
      await price(n);
      // A run that broke off before the brain got its text.
      if (n === 26) appendFileSync(items, `${JSON.stringify({ ...last(), made: [...last().made, { ...last().made.at(-1), text: 'never', save: crypto.randomUUID() }] })}\n`);
    }
    expect(Bun.spawnSync(['git', '-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qam', 'mine'], { cwd: folder }).exitCode).toBe(0);
    await until(async () => (await conflicts()).length === updates.length);
    expect(await conflicts()).toHaveLength(updates.length);
    await price(22);
    expect(await conflicts()).toEqual([]);
    const { content } = await get(source, 'posts/1');
    expect([30, ...updates, 22].map(n => times(content, `Price ${n}.`)).concat(times(content, 'I bought two.')), content).toEqual([0, ...updates.map(() => 0), 1, 1]);
  }, 60_000);

  test('a run that waits for the same account says so', async () => {
    const lock = await acquirePageLock(collectorLockName(source.account), { lockRoot: files });
    try { expect((await store.withAccount(source, async () => {})).stopped?.reason).toBe('busy'); } finally { await lock!.release(); }
  });
});
