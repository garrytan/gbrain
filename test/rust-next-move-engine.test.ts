/**
 * `gbrain pages move` on a rust-next brain, with the real engine and a stand-in for the embedding model's server.
 *
 * 1. Protects: a moved page keeps its text, links, facts and embeddings, is in one source at a time and in that one's repository, and a private page
 *    stays private on every way there and back.
 * 2. Fails when: a preview changes something, a move opens a page, loses a link or pays for an embedding again, or something else than what the preview
 *    showed is moved.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The workflow that builds the engine runs the files it names. This brings the copy from Postgres along.
import './helpers/rust-next-copy-engine.ts';
import './helpers/rust-next-over-and-back-engine.ts';
import './helpers/rust-next-own-folder-engine.ts';
import './helpers/rust-next-google-moved-engine.ts';
import './helpers/rust-next-google-renamed-engine.ts';
import './helpers/rust-next-google-own-page-engine.ts';
import './helpers/rust-next-moved-collector-engine.ts';
import './helpers/rust-next-own-checkout-engine.ts';
import './helpers/rust-next-open-rounds-engine.ts';
import './helpers/rust-next-limited-engine.ts';
import './helpers/rust-next-half-way-engine.ts';
import './helpers/rust-next-hidden-chats-engine.ts';
import './helpers/rust-next-made-from-engine.ts';
import './helpers/rust-next-only-read-folder-engine.ts';
import './helpers/rust-next-renamed-origin-engine.ts';
import './helpers/rust-next-while-moving-engine.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = mkdtempSync(join(tmpdir(), 'me-'));
const dir = join(home, 'b');
const PLAN = '---\ntitle: The plan\n---\n\nAsk [[people/zed-example]] about the harbour first.\n';
let server: { port: number; stop(force?: boolean): void };
/** How often a passage of the plan was. */
let sent = 0;

async function gbrain(args: string[], stdin = '', more: Record<string, string> = {}) {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, GBRAIN_EMBEDDING_MODEL: _e, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...rest, GBRAIN_HOME: home, LLAMA_SERVER_BASE_URL: `http://127.0.0.1:${server.port}/v1`, ...more }, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, json: () => JSON.parse(out) };
}
const repo = (source: string) => join(home, 'pages', source);
const git = (source: string, ...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=person', '-c', 'user.email=person@example.com', ...args], { cwd: repo(source) }).stdout.toString();
const inGit = (source: string, slug: string) => git(source, 'show', `main:${slug}.md`);
async function soon<T>(ask: () => T | Promise<T>, good: (said: T) => boolean): Promise<T> {
  for (const until = Date.now() + 20_000; ;) {
    const said = await ask();
    if (good(said) || Date.now() > until) return said;
    await Bun.sleep(200);
  }
}
const move = (from: string, to: string, ...more: string[]) => gbrain(['pages', 'move', 'notes/plan', '--from', from, '--to', to, ...more]);
/** Looks, and moves what it saw. */
async function moved(from: string, to: string, ...more: string[]) {
  const { hash, ...seen } = (await move(from, to, ...more, '--json')).json();
  const done = (await move(from, to, ...more, '--apply', '--expect', hash, '--json')).json();
  return { seen, done };
}
const reads = async (source: string, ...as: string[]) => (await gbrain(['get', 'notes/plan', '--source', source, ...as])).out;
const found = async (words: string, ...as: string[]) => ((await gbrain(['query', words, '--json', ...as])).json() as Array<{ slug: string; citation: { source: string } }>).map(r => `${r.citation.source}/${r.slug}`);

describe.skipIf(!PROGRAM)('moving pages with the real engine', () => {
  beforeAll(async () => {
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
      const texts = [((await req.json()) as { input: string | string[] }).input].flat();
      sent += texts.filter(t => t.includes('Ask ')).length;
      return Response.json({ object: 'list', model: 'tiny', data: texts.map((_, index) => ({ object: 'embedding', index, embedding: [1, 0, 0] })), usage: { prompt_tokens: 1, total_tokens: 1 } });
    } }) as typeof server;
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM, embedding_model: 'llama-server:tiny', embedding_dimensions: 3 }));
    const sources = ['default', 'mine', 'bobs'];
    for (const source of sources) {
      mkdirSync(repo(source), { recursive: true });
      git(source, 'init', '-q', '-b', 'main', '.');
    }
    writeFileSync(join(home, 'sources.json'), JSON.stringify(sources.map(source => ({ source, root: repo(source), branch: 'main' }))));
    const run = async (...args: string[]) => expect(await Bun.spawn([PROGRAM, ...args], { stdout: 'ignore', stderr: 'inherit' }).exited).toBe(0);
    await run('create', dir, '--columns', '{"llama_server_tiny_3":3}', '--sources', join(home, 'sources.json'));
    const changes = [{ PutSettings: { owner: 'alice' } }, ...['alice', 'bob'].map(id => ({ PutMember: { id, email: `${id}@example.com` } })), { PutSource: { id: 'default' } }, { PutSource: { id: 'mine', private_to: 'alice' } }, { PutSource: { id: 'bobs', owners: ['bob'] } }];
    writeFileSync(join(home, 'changes.jsonl'), changes.map(change => `${JSON.stringify({ change })}\n`).join(''));
    writeFileSync(join(home, 'vectors.jsonl'), '');
    await run('load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl'));
    expect((await gbrain(['put', 'people/zed-example'], 'Zed Example wrote [[notes/plan]].\n')).err).not.toContain('error');
    expect((await gbrain(['put', 'notes/plan'], PLAN)).code).toBe(0);
    await soon(() => inGit('default', 'notes/plan'), said => said !== '');
    expect((await gbrain(['embed'])).code).toBe(0);
  }, 90_000);
  afterAll(async () => { await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited; server.stop(true); rmSync(home, { recursive: true, force: true }); });

  test('an open page goes to a private source and back, with its text, and nothing is embedded again', async () => {
    const text = await reads('default');
    const paid = sent;
    expect(paid).toBe(1);
    expect(await found('harbour', '--as', 'bob')).toContain('default/notes/plan');
    const seen = await move('default', 'mine');
    expect(seen).toMatchObject({ code: 0, out: expect.stringContaining('Would move 1 page from default to mine:\n  notes/plan (file notes/plan.md)') });
    expect(await reads('default')).toBe(text);

    const { done } = await moved('default', 'mine');
    expect(done).toMatchObject({ status: 'moved', from: 'default', to: 'mine', blocked: [], pages: [{ slug: 'notes/plan', status: 'moved', new_path: 'notes/plan.md' }], undo: ['gbrain', 'pages', 'move', 'notes/plan', '--from', 'mine', '--to', 'default', '--open'] });
    expect([await reads('mine'), await reads('default')]).toEqual([text, '']);
    expect(await reads('mine', '--as', 'bob')).toBe('');
    expect(await found('harbour', '--as', 'bob')).not.toContain('mine/notes/plan');
    expect(await found('harbour')).toContain('mine/notes/plan');
    expect(await soon(() => [inGit('mine', 'notes/plan'), inGit('default', 'notes/plan')], ([there, here]) => there !== '' && here === '')).toEqual([text, '']);
    expect((await move('default', 'mine')).out).toContain('Already in mine: notes/plan');

    expect((await gbrain((done.undo as string[]).slice(1, -1).concat('--open', '--json'))).json()).toMatchObject({ status: 'preview', pages: [{ marks_private: null }] });
    expect((await moved('mine', 'default', '--open')).done.status).toBe('moved');
    expect(await reads('default', '--as', 'bob')).toBe(text);
    expect((await gbrain(['embed', '--dry-run', '--json'])).json().left.passages).toBe(0);
    expect(sent).toBe(paid);
  }, 90_000);

  test('a page that was private only by where it was says so itself when it leaves', async () => {
    await moved('default', 'mine');
    expect(await soon(() => inGit('default', 'notes/plan'), said => said === '')).toBe('');
    const { seen, done } = await moved('mine', 'default');
    expect([seen.pages[0].marks_private, done.status, done.undo.includes('--open')]).toEqual(['leaves_private_source', 'moved', false]);
    expect(await reads('default')).toContain('visibility: private');
    expect(await reads('default', '--as', 'bob')).toBe('');
    // And with --open there and back, too.
    await moved('default', 'mine', '--open');
    await moved('mine', 'default', '--open');
    expect(await reads('default', '--as', 'bob')).toBe('');
    expect(await found('harbour', '--as', 'bob')).not.toContain('default/notes/plan');
    // Its text says that it's private, so it stays out of the open repository.
    await soon(() => inGit('mine', 'notes/plan'), said => said === '');
    expect([inGit('mine', 'notes/plan'), inGit('default', 'notes/plan'), git('default', 'log', '--all', '-p').includes('visibility: private')]).toEqual(['', '', false]);
  }, 90_000);

  test('only what the preview showed is moved, and one page that can\'t go doesn\'t hold up the others', async () => {
    expect((await gbrain(['put', 'notes/other'], 'here\n')).code).toBe(0);
    expect((await gbrain(['put', 'notes/taken'], 'here\n')).code).toBe(0);
    expect((await gbrain(['put', 'notes/taken', '--source', 'mine'], 'there\n')).code).toBe(0);
    const both = ['pages', 'move', 'notes/other', 'notes/taken', 'notes/none', '--from', 'default', '--to', 'mine'];
    const first = (await gbrain([...both, '--json'])).json();
    expect(first.blocked.map((b: { slug: string; code: string }) => [b.slug, b.code])).toEqual([['notes/taken', 'page_identity_changed'], ['notes/none', 'page_not_found']]);
    expect((await gbrain(['put', 'notes/other', '--force'], 'changed\n')).code).toBe(0);
    const stale = await gbrain([...both, '--apply', '--expect', first.hash]);
    expect(stale).toMatchObject({ code: 1, out: expect.stringContaining('Refused (preview_changed)') });
    const { hash } = (await gbrain([...both, '--json'])).json();
    const done = await gbrain([...both, '--apply', '--expect', hash]);
    expect(done).toMatchObject({ code: 0, out: expect.stringContaining('notes/other: moved\nnotes/taken: not moved: ') });
    expect((await gbrain(['get', 'notes/other', '--source', 'mine'])).out).toContain('changed');
    expect((await gbrain(['get', 'notes/taken', '--source', 'mine'])).out).toContain('there');
  }, 90_000);

  test('before a private page goes to a member\'s source, the preview says who reads it there', async () => {
    expect((await gbrain(['put', 'notes/safe'], '---\nvisibility: private\n---\n\nThe harbour code is 4711.\n')).err).not.toContain('private_for_others');
    const go = (to: string, ...more: string[]) => gbrain(['pages', 'move', 'notes/safe', '--from', 'default', '--to', to, ...more]);
    expect((await go('mine')).out).not.toContain('is for');
    expect((await go('bobs')).out).toContain('What is private in the source bobs is for bob, and also for their agents.');
    const { hash, notes } = (await go('bobs', '--json')).json();
    expect(notes).toHaveLength(1);
    expect((await go('bobs', '--apply', '--expect', hash, '--json')).json().status).toBe('moved');
    expect((await gbrain(['put', 'notes/other', '--source', 'bobs'], '---\nvisibility: private\n---\n\nHello.\n')).err).toContain('Note [private_for_others]: What is private in the source bobs');
  }, 60_000);

  test('nobody but the owner at the brain\'s own machine moves a page', async () => {
    const args = ['pages', 'move', 'notes/taken', '--from', 'default', '--to', 'mine'];
    for (const [more, env] of [[['--as', 'alice'], {}], [[], { GBRAIN_ENFORCED_MEMBER: 'bob' }]] as Array<[string[], Record<string, string>]>) {
      const said = await gbrain([...args, ...more], '', env);
      expect(said.code).not.toBe(0);
      expect(said.out).not.toContain('Would move');
    }
    const other = await gbrain(['pages', 'purge-deleted']);
    expect([other.code === 0, other.err.includes('`pages move`')]).toEqual([false, true]);
  }, 60_000);
});
