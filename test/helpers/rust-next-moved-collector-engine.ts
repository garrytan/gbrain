/**
 * A collector's source of a brain that `gbrain engine move` brings to the rust-next engine, and back, and there again, with a made-up service.
 *
 * 1. Protects: the account keeps its source and goes on where it stood; a page that its owner removed for good on either side stays away; what somebody
 *    wrote on a page is there once, a page of their own where they had deleted the service's stays theirs, and no old text of the service beside it; a source that was added on the Rust engine is its owner's alone afterwards.
 * 2. Fails when: the account gets a second source, a removed page is made again, a note is lost or doubled, or a position or a set-aside item is forgotten.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The old brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 * 4. No production seam: the commands run as their own processes, and the service asks the stores that `gbrain sync` uses.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RustCollectorStore } from '../../src/cli/rust-next/collector-store.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import { BrainCollectorStore } from '../../src/core/connectors/saving-brain.ts';
import type { CollectorRun, CollectorStore } from '../../src/core/connectors/saving.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { options } from './connector-fixture.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const home = realpathSync(mkdtempSync(join(tmpdir(), 'mc-')));
const folders: string[] = [];
type Row = Record<string, any>;
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
const env = { ...rest, HOME: home, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword', GBRAIN_RUST_NEXT_BIN: PROGRAM };
const before = { HOME: process.env.HOME, GBRAIN_HOME: process.env.GBRAIN_HOME };

async function gbrain(args: string[], stdin = '') {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, all: out + err };
}
const ok = async (args: string[], stdin = '') => { const r = await gbrain(args, stdin); expect(r.code, `gbrain ${args.join(' ')}\n${r.all}`).toBe(0); return r.out; };
const config = () => JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as GBrainConfig;
async function inOld<T>(what: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine: BrainEngine = url ? new PostgresEngine() : new PGLiteEngine();
  await engine.connect(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: config().database_path });
  try { return await what(engine); } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
}
const withStore = <T>(what: (store: CollectorStore) => Promise<T>): Promise<T> =>
  config().engine === 'rust-next' as GBrainConfig['engine'] ? what(new RustCollectorStore({ ...config(), rust_next_bin: PROGRAM } as GBrainConfig)) : inOld(engine => what(new BrainCollectorStore(engine, options)));

/** The name of a post's page. One of them ends in the hash of its item, as the names of mail and events do. */
const at = (post: string) => `posts/${post}${post === 'pruned' ? `-${createHash('sha256').update(post).digest('hex').slice(0, 8)}` : ''}`;

/** One run, in which the service has all of these posts in this wording. Gives the source, what the run found kept, and what became of each post. */
const run = (account: string, words: string, posts: string[], more: (run: CollectorRun) => Promise<void> = async () => undefined, sourceId?: string) => withStore(async store => {
  const source = await store.openSource({ account: { service: 'post', id: account, label: `@${account}` }, ownerOnly: true, settings: { start: '2026-01-01' }, ...(sourceId ? { sourceId } : {}) });
  const did: Row = { source: source.id, settings: source.settings, ownerOnly: source.ownerOnly, label: source.account.label };
  const result = await store.withAccount(source, async run => {
    Object.assign(did, { position: run.position(), aside: run.aside().map(({ item }) => item) });
    for (const item of posts) did[item] = (await run.savePage({ item, part: 'posts', path: `${at(item)}.md`, private: item === 'closed', markdown: `---\ntype: note\ntitle: Post ${item}\n---\n\nThe words of ${item}.\n\n${words}\n` })).status;
    await run.keep(words);
    await more(run);
  });
  expect(result.stopped).toBeNull();
  return did;
});
const get = async (source: string, post: string) => { const { code, out } = await gbrain(['get', at(post), '--source', source]); return code ? null : out; };
const there = async (source: string, posts: string[]) => { const all = []; for (const post of posts) if (await get(source, post)) all.push(post); return all; };
/** 19: the page is gone, and the old engine can't promise that nothing else says it. */
const removeForGood = async (source: string, post: string) => {
  const { revision } = JSON.parse(await ok(['get', at(post), '--source', source, '--json']));
  const { code, all } = await gbrain(['delete', at(post), '--source', source, '--purge', '--expected-revision', revision]);
  expect([0, 19], all).toContain(code);
};
const note = async (source: string, post: string, text: string) => ok(['put', at(post), '--source', source, '--force'], `${(await get(source, post))!.trim()}\n\n${text}\n`);
const times = (text: string, part: string) => text.split(part).length - 1;
const move = async (name: string) => { folders.push(join(home, name)); await ok(['engine', 'move', '--to', join(home, name), '--leave-out', 'tasks']); };
/** The owner deletes the item's page and puts one of his own there, which its service may neither change nor delete. */
const bread = (post: string) => `# Bread ${post}\n\nMy own recipe: 500 g of flour.\n`;
const putOwn = async (post: string) => { await ok(['delete', at(post), '--source', 'post', '--force']); await ok(['put', at(post), '--source', 'post', '--force'], bread(post)); };
const expectOwn = async (words: string, posts: string[]) => {
  const became: Row = {};
  expect(await run('me', words, posts, async run => { for (const item of posts) became[item] = (await run.deletePage(item, 'service_deleted')).status; })).toMatchObject(Object.fromEntries(posts.map(post => [post, 'refused'])));
  expect(became).toEqual(Object.fromEntries(posts.map(post => [post, 'absent'])));
  for (const post of posts) { const text = (await get('post', post))!; expect([times(text, '500 g of flour'), times(text, `The words of ${post}.`), times(text, words)], text).toEqual([1, 0, 0]); }
};
/** The text of this run alone, and each note once. */
const expectPost = async (source: string, post: string, words: string, older: string[], notes: string[]) => {
  const text = (await get(source, post))!;
  expect([post, times(text, `The words of ${post}.`), times(text, words), ...older.map(one => times(text, one)), ...notes.map(one => times(text, one))], text).toEqual([post, 1, 1, ...older.map(() => 0), ...notes.map(() => 1)]);
};

describe.skipIf(!PROGRAM)('a collector of a moved brain', () => {
  /** Before the move each got a note. Then the service deleted the first, which stays for the note, and the owner the others. One of them only gets text added. */
  const BACK = ['gone-there', 'deleted-there', 'day'];
  const POSTS = ['stays', 'noted', 'removed', 'closed', 'bare', 'later'];
  beforeAll(async () => {
    Object.assign(process.env, { HOME: home, GBRAIN_HOME: home });
    if (url) {
      const engine = new PostgresEngine();
      await engine.connect({ engine: 'postgres', database_url: url });
      try { for (const sql of ['DROP SCHEMA public CASCADE', 'CREATE SCHEMA public']) await engine.executeRaw(sql); await engine.initSchema(); } finally { await engine.disconnect(); }
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: url }));
    } else await ok(['init', '--pglite', '--no-embedding', '--non-interactive']);
    await ok(['put', 'kettle'], '# Kettle\n\nA copper kettle.\n');
    expect(await run('me', 'First wording.', [...POSTS, 'before', 'since', 'swung', 'again', 'pruned', ...BACK])).toMatchObject({ source: 'post', position: null, stays: 'saved', closed: 'saved' });
    for (const post of ['removed', 'closed']) await removeForGood('post', post);
    await note('post', 'noted', 'My note from before the move.');
    await ok(['put', 'posts/bare', '--source', 'post', '--force'], '# Post bare\n\nThe words of bare.\n\nFirst wording.\n\nI took the header out.\n');
    expect(await run('me', 'Second wording.', ['stays', 'removed', 'closed'], async run => { await run.setAside({ item: 'odd' }, Object.assign(new Error('can\'t be read'), { code: 'odd_post' })); }))
      .toMatchObject({ position: 'First wording.', stays: 'saved', removed: 'removed_by_owner', closed: 'removed_by_owner' });
    await putOwn('before');
    // The old brain has a later text of its service than the one it says now.
    await run('me', 'In between.', ['again']);
    await ok(['put', at('again'), '--source', 'post', '--force'], '# Post again\n\nThe words of again.\n\nFirst wording.\n');
    // Nothing says any more which of its text is the service's.
    await note('post', 'pruned', 'My note on a page without older versions.');
    await inOld(async engine => {
      const [{ id }] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'post' AND slug = $1", [at('pruned')]) as [{ id: number }];
      await engine.executeRaw('DELETE FROM page_versions WHERE page_id = $1', [id]);
      await engine.executeRaw('UPDATE pages SET version_history_gap_at = now() WHERE id = $1', [id]);
    });
    for (const post of BACK) await note('post', post, 'My note on a deleted page.');
    await run('me', 'Second wording.', [], async run => { expect((await run.deletePage('gone-there', 'service_deleted')).status).toBe('kept'); });
    for (const post of ['deleted-there', 'day']) await ok(['delete', at(post), '--source', 'post', '--force']);
    await move('rust');
  }, 300_000);
  afterAll(async () => {
    for (const dir of folders) await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore', stderr: 'ignore' }).exited;
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(home, { recursive: true, force: true });
  });

  test('the account goes on with its source on the Rust engine, and what was removed for good stays away', async () => {
    const { last_run, last_good_at, older_items, ...state } = JSON.parse(readFileSync(join(folders[0]!, 'collectors', 'post.state'), 'utf8'));
    expect([state.positions, state.aside.map(({ item, code }: Row) => [item, code]), last_run.sourceId, last_good_at > 0, older_items]).toEqual([{ '': '"Second wording."' }, [['odd', 'odd_post']], 'post', true, 'done']);
    expect(await run('me', 'Third wording.', POSTS)).toEqual({ source: 'post', settings: { start: '2026-01-01' }, ownerOnly: true, label: '@me', position: 'Second wording.', aside: [],
      stays: 'saved', noted: 'saved', removed: 'removed_by_owner', closed: 'removed_by_owner', bare: 'saved', later: 'saved' });
    expect(await there('post', POSTS)).toEqual(['stays', 'noted', 'bare', 'later']);
    await expectPost('post', 'stays', 'Third wording.', ['First wording.', 'Second wording.'], []);
    await expectPost('post', 'noted', 'Third wording.', ['First wording.'], ['My note from before the move.']);
    await expectPost('post', 'bare', 'Third wording.', ['First wording.'], ['I took the header out.']);
    await expectOwn('Third wording.', ['before']);
    expect(await run('me', 'Third wording.', ['gone-there', 'deleted-there'], async run => {
      expect(await run.addText({ item: 'day', part: 'posts', path: 'posts/day.md', private: false, head: '---\ntype: note\ntitle: Post day\n---\n', text: 'One more line.\n', requestId: crypto.randomUUID() })).toEqual({ status: 'deleted', slug: 'posts/day' });
    })).toMatchObject({ 'gone-there': 'saved', 'deleted-there': 'saved' });
    for (const post of ['gone-there', 'deleted-there']) await expectPost('post', post, 'Third wording.', ['First wording.'], ['My note on a deleted page.']);
    await run('me', 'Third wording.', ['only-there']);
    await run('me', 'Third wording.', ['pruned']);
    await expectPost('post', 'pruned', 'Third wording.', [], ['My note on a page without older versions.']);
    // Deleted with a text that it had before another one.
    for (const words of ['In between.', 'First wording.']) await run('me', words, ['swung']);
    for (const post of ['since', 'only-there', 'swung']) await putOwn(post);
    await ok(['delete', at('again'), '--source', 'post', '--force']);
    await ok(['put', at('again'), '--source', 'post', '--force'], '# Post again\n\nThe words of again.\n\nFirst wording.\n');
    await expectOwn('Third wording.', ['since', 'only-there', 'swung']);
  }, 120_000);

  test('an account that a move before this left behind is named, with the way to take it along, and gets no second source', async () => {
    const files = join(folders[0]!, 'collectors'), says = 'Run gbrain engine back, then gbrain engine move --to <new folder>';
    renameSync(files, `${files}-away`);
    try {
      expect((await gbrain(['sync', '--source', 'post', '--no-embed'])).all).toMatch(/post: it gets nothing new from post here.*Run gbrain engine back/);
      expect((await gbrain(['doctor'])).all).toContain('post: it gets nothing new from post here');
      for (const sourceId of ['post', 'post-2', undefined]) await expect(run('me', 'Never.', [], undefined, sourceId)).rejects.toMatchObject({ code: 'invalid_params', suggestion: expect.stringContaining(says) });
      expect(JSON.parse(await ok(['sources', 'list', '--json'])).sources.map((s: Row) => s.id)).not.toContain('post-2');
    } finally { rmSync(files, { recursive: true, force: true }); renameSync(`${files}-away`, files); }
    expect((await gbrain(['sync', '--source', 'kettle', '--no-embed'])).all).not.toContain('nothing new from post');
    expect((await gbrain(['doctor'])).all).not.toContain('nothing new from post');
  }, 120_000);

  test('the key of a service that is read here can be looked at and taken out', async () => {
    const isGone = await gbrain(['connectors', 'status', 'slack', '--account', 'work']);
    expect(isGone.all).toContain('gbrain connectors auth slack --account work --token -');
    expect((await gbrain(['connectors', 'auth', 'slack', '--account', 'work', '--token', 'not-on-the-command-line'])).all).toContain('Pipe it on stdin instead');
    expect((await gbrain(['connectors', 'logout', 'slack', '--account', 'work'])).all).not.toContain('engine_capability_missing');
    expect((await gbrain(['connectors', 'status', 'chatgpt'])).all).toContain('engine_capability_missing');
  }, 60_000);

  test('what came and was removed on the Rust engine is so in the old brain too, also in a source that was added there', async () => {
    const added = ['new', 'gone', 'remarked'];
    expect(await run('me', 'Fourth wording.', ['stays', 'noted', ...added])).toMatchObject({ source: 'post', new: 'saved' });
    expect(await run('other', 'First wording.', added, undefined, 'second')).toMatchObject({ source: 'second', position: null, ownerOnly: true, new: 'saved' });
    // So often that the first wording isn't among the last ones any more.
    for (const words of ['Draft 2.', 'Draft 3.', 'Draft 4.', 'Draft 5.', 'Draft 6.', 'Draft 7.']) await run('other', words, added);
    for (const source of ['post', 'second']) { await removeForGood(source, 'gone'); await note(source, 'remarked', 'My note on the Rust engine.'); }
    await removeForGood('post', 'later');
    expect(await ok(['engine', 'back'])).toContain('Everything that was saved');

    const all = [...POSTS, ...added];
    expect(await run('me', 'Fifth wording.', all)).toMatchObject({ source: 'post', ownerOnly: true, position: 'Fourth wording.', stays: 'saved', removed: 'removed_by_owner', closed: 'removed_by_owner', later: 'removed_by_owner', gone: 'removed_by_owner' });
    expect(await run('other', 'Last draft.', added)).toMatchObject({ source: 'second', label: '@other', settings: { start: '2026-01-01' }, ownerOnly: true, position: 'Draft 7.', new: 'saved', gone: 'removed_by_owner', remarked: 'saved' });
    expect([await there('post', all), await there('second', added)]).toEqual([['stays', 'noted', 'bare', 'new', 'remarked'], ['new', 'remarked']]);
    const older = ['First wording.', 'Second wording.', 'Third wording.', 'Fourth wording.'], drafts = ['First wording.', 'Draft 2.', 'Draft 6.', 'Draft 7.'];
    await expectPost('post', 'stays', 'Fifth wording.', older, []);
    await expectPost('post', 'noted', 'Fifth wording.', older, ['My note from before the move.']);
    await expectPost('post', 'bare', 'Fifth wording.', older, ['I took the header out.']);
    await expectPost('post', 'remarked', 'Fifth wording.', older, ['My note on the Rust engine.']);
    await expectOwn('Fifth wording.', ['before', 'since', 'only-there', 'swung']);
    expect(await run('me', 'Fifth wording.', ['again'])).toMatchObject({ again: 'refused' });
    await run('me', 'Fifth wording.', BACK);
    for (const post of BACK) await expectPost('post', post, 'Fifth wording.', older, ['My note on a deleted page.']);
    await expectPost('second', 'new', 'Last draft.', drafts, []);
    await expectPost('second', 'remarked', 'Last draft.', drafts, ['My note on the Rust engine.']);
  }, 300_000);

  test('a second move keeps all of it', async () => {
    await move('rust-2');
    const all = [...POSTS, 'new', 'gone', 'remarked'];
    expect(await run('me', 'Sixth wording.', all)).toMatchObject({ source: 'post', position: 'Fifth wording.', removed: 'removed_by_owner', closed: 'removed_by_owner', later: 'removed_by_owner', gone: 'removed_by_owner' });
    expect(await run('other', 'Another draft.', ['new', 'gone', 'remarked'])).toMatchObject({ source: 'second', position: 'Last draft.', ownerOnly: true, gone: 'removed_by_owner' });
    expect([await there('post', all), await there('second', ['new', 'gone', 'remarked'])]).toEqual([['stays', 'noted', 'bare', 'new', 'remarked'], ['new', 'remarked']]);
    await expectPost('post', 'noted', 'Sixth wording.', ['First wording.', 'Fifth wording.'], ['My note from before the move.']);
    await expectPost('post', 'remarked', 'Sixth wording.', ['Fourth wording.', 'Fifth wording.'], ['My note on the Rust engine.']);
    await expectPost('second', 'remarked', 'Another draft.', ['Last draft.', 'Draft 7.'], ['My note on the Rust engine.']);
  }, 180_000);
});
