/**
 * `gbrain engine move` for an ordinary brain: an agent saves the whole time, over pages that its owner wrote too, the notes are in the owner's own repository
 * without Git durability, and that repository may keep its branches in a reftable. Another repository of his can have a Google source's folder in it.
 *
 * 1. Protects: such a move gets to its end, with every save, deletion and proposal, and what is committed afterwards has the owner's name.
 * 2. Fails when: something that came in while the brain was copied stops the move or is missing afterwards, a proposal is gone without a word, a commit is
 *    gbrain's where the owner's own Git would have named him, or something of his that wasn't committed before is.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeRows } from '../../src/core/brain-copy/bring-close.ts';
import { markClosed, readClosed } from '../../src/core/brain-copy/closed.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { writeArchiveLedger } from '../../src/core/transcripts/archive-pending.ts';
import { addThread } from './connector-holds-fixture.ts';
import { contact, madeUpGoogle } from './made-up-google.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hw-')));
const homes: string[] = [];
type Row = Record<string, any>;
const OWNER = 'Alice Example <alice@example.com>', ME = 'alice@example.com';
const { mail, people, server } = madeUpGoogle(ME);

const envOf = (home: string, bin = PROGRAM) => {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
  return { ...rest, HOME: home, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword', FAKE_TOKEN: 'made-up', GBRAIN_GOOGLE_API_BASE_URL: `http://127.0.0.1:${server.port}`, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1', GBRAIN_RUST_NEXT_BIN: bin };
};
async function gbrain(home: string, args: string[], stdin = '', bin?: string) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: envOf(home, bin), stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
async function done(home: string, args: string[], stdin = ''): Promise<string> {
  const { out, err, code } = await gbrain(home, args, stdin);
  expect(code, `gbrain ${args.join(' ')}\n${out}\n${err}`).toBe(0);
  return out;
}
const notes = (home: string) => join(home, 'notes');
/** The owner's own Git: his name is in his settings. */
const gitIn = (at: string, home: string, args: string[]) => {
  const p = Bun.spawnSync(['git', '-C', at, ...args], { env: { ...process.env, HOME: home } });
  expect(p.exitCode, `git ${args.join(' ')}\n${p.stderr.toString()}`).toBe(0);
  return p.stdout.toString();
};
const git = (home: string, ...args: string[]) => gitIn(notes(home), home, args);
/** Another repository of his, which is no source. A folder in it has his mail. */
const life = (home: string) => join(home, 'life');
const write = (home: string, path: string, text: string) => { mkdirSync(dirname(join(notes(home), path)), { recursive: true }); writeFileSync(join(notes(home), path), text); };
const commit = (home: string, ...paths: string[]) => { git(home, 'add', '--', ...paths); git(home, 'commit', '-qm', 'By hand', '--', ...paths); };
type Save = { slug: string; text: string | null };
const argsOf = ({ slug, text }: Save) => (text === null ? ['delete', slug, '--force', '--source', 'vault'] : ['put', slug, '--force', '--source', 'vault']);
const save = (home: string, it: Save) => done(home, argsOf(it), it.text ?? '');
const get = async (home: string, slug: string) => (await gbrain(home, ['get', slug, '--source', 'vault'])).out.replace(/^\[gbrain\].*\n/gm, '');
const over = (home: string, bin?: string, ...more: string[]) => gbrain(home, ['engine', 'move', '--to', join(home, 'rust'), ...more], '', bin);
const back = (home: string) => gbrain(home, ['engine', 'back']);
async function soon(home: string, ask: () => boolean, seconds = 30): Promise<void> {
  for (const until = Date.now() + seconds * 1000; Date.now() < until; await Bun.sleep(100)) if (ask()) return;
  expect(ask(), git(home, 'log', '--stat') + git(home, 'status')).toBe(true);
}
const inHead = (home: string, path: string) => (git(home, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').includes(path) ? git(home, 'show', `HEAD:${path}`) : null);
async function inOld<T>(home: string, what: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = url ? new PostgresEngine() : new PGLiteEngine(), config = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as Row;
  await engine.connect(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: (config.moved_from ?? config).database_path });
  try { return await withEngineScope(engine, () => what(engine)); } finally { await engine.disconnect(); }
}
const proposals = (home: string) => inOld(home, e => e.executeRaw<Row>("SELECT id, action, status, before_state->>'slug' AS slug FROM trust_proposals ORDER BY id"));

/**
 * Moves the brain, and saves these while it's copied: another process does, when all rows are in and before they are compared. PGLite has room for one process,
 * so there the move is stopped at that moment, and goes on after the saves.
 */
async function overWhile(home: string, saves: Save[], ...more: string[]) {
  const bin = join(home, 'program'), hook = join(home, 'saves.sh'), log = join(home, 'saves.log');
  const lines = saves.map((it, i) => { const from = join(home, `save-${i}`); writeFileSync(from, it.text ?? ''); return `bun --no-env-file src/cli.ts ${argsOf(it).map(a => `'${a}'`).join(' ')} < '${from}' >> '${log}' 2>&1 || echo FAILED >> '${log}'`; });
  writeFileSync(hook, `${lines.join('\n')}\n`);
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = compare ] && [ ! -e '${hook}.done' ]; then touch '${hook}.done'; ${url ? `sh '${hook}' < /dev/null` : 'exit 1'}; fi\nexec '${PROGRAM}' "$@"\n`, { mode: 0o755 });
  if (!url) {
    expect((await over(home, bin, ...more)).err).toContain('compare stopped');
    for (const it of saves) await save(home, it);
  }
  const it = await over(home, bin, ...more);
  expect(existsSync(`${hook}.done`)).toBe(true);
  if (url) expect(readFileSync(log, 'utf8')).not.toContain('FAILED');
  return it;
}

const SECRET = '---\nvisibility: private\n---\n# Secret\n\nNobody else reads this.\n';
/** The old brain writes files here and commits none of them. */
async function brain({ reftable = false, google = false } = {}): Promise<string> {
  const home = join(root, `h${homes.length + 1}`);
  homes.push(home);
  mkdirSync(notes(home), { recursive: true });
  writeFileSync(join(home, '.gitconfig'), `[user]\nname = Alice Example\nemail = alice@example.com\n${reftable ? '[init]\ndefaultRefFormat = reftable\n' : ''}`);
  if (url) {
    const engine = new PostgresEngine();
    await engine.connect({ engine: 'postgres', database_url: url });
    try { await engine.executeRaw('DROP SCHEMA public CASCADE'); await engine.executeRaw('CREATE SCHEMA public'); } finally { await engine.disconnect(); }
  }
  Bun.spawnSync(['git', 'init', '-q', '--bare', '-b', 'main', join(home, 'remote.git')]);
  git(home, 'init', '-q', '-b', 'main');
  for (const name of ['one', 'two', 'three']) write(home, `people/${name}-example.md`, `---\ntitle: ${name}\ntype: person\n---\n\nTheir owner wrote about ${name}.\n`);
  write(home, 'notes/goes.md', '# Goes\n\nIt will be deleted.\n');
  write(home, 'notes/plain.md', '# Plain\n\nNothing happens to it.\n');
  write(home, 'README.md', '# About\n');
  git(home, 'add', '-A');
  git(home, 'commit', '-qm', 'First');
  git(home, 'remote', 'add', 'origin', join(home, 'remote.git'));
  git(home, 'push', '-qu', 'origin', 'main');
  await done(home, ['init', ...(url ? ['--url', url] : ['--pglite']), '--no-embedding', '--non-interactive']);
  for (let i = 1; (await gbrain(home, ['sources', 'add', 'vault', '--path', notes(home)])).code !== 0; i++) { expect(i).toBeLessThan(10); await Bun.sleep(1000); }
  await done(home, ['sync', '--source', 'vault']);
  await save(home, { slug: 'notes/secret', text: SECRET });
  if (google) {
    mkdirSync(life(home));
    writeFileSync(join(life(home), 'plans.md'), '# Plans\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-qm', 'Mine']]) gitIn(life(home), home, args);
    await done(home, ['sources', 'add', 'mail', '--kind', 'google', '--account', ME, '--access', 'env', '--token-env', 'FAKE_TOKEN', '--services', 'gmail,contacts', '--dir', join(life(home), 'mail')]);
    await done(home, ['sync', '--source', 'mail', '--no-embed']);
  }
  expect(git(home, 'status', '--short')).toBe('?? notes/secret.md\n');
  return home;
}
const about = (name: string, text: string) => `---\ntitle: ${name}\ntype: person\n---\n\n${text}\n`;
const MEANWHILE: Save[] = [
  { slug: 'people/one-example', text: about('one', 'An agent knows more about one.') },
  { slug: 'notes/new', text: '# New\n\nAn agent wrote this while the brain was copied.\n' },
  { slug: 'notes/goes', text: null },
  { slug: 'notes/secret', text: SECRET.replace('Nobody', 'Still nobody') },
];

describe.skipIf(!PROGRAM)('a move of an ordinary brain gets to its end', () => {
  afterAll(() => {
    for (const home of homes) for (const folder of ['rust', 'r2', 'r3', 'r4']) Bun.spawnSync([PROGRAM, 'stop', join(home, folder)]);
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test('with what an agent saves and deletes while it is copied, also over a page of its owner, and commits it with the owner\'s name', async () => {
    const home = await brain(), before = git(home, 'rev-parse', 'HEAD').trim(), remote = git(home, 'ls-remote', 'origin');
    const it = await overWhile(home, MEANWHILE);
    expect([it.code, it.err, it.out]).toEqual([0, expect.any(String), expect.any(String)]);
    expect([await get(home, 'people/one-example'), await get(home, 'notes/new'), await get(home, 'notes/secret'), (await gbrain(home, ['get', 'notes/goes', '--source', 'vault'])).code])
      .toEqual([expect.stringContaining('knows more'), expect.stringContaining('while the brain was copied'), expect.stringContaining('Still nobody'), 1]);
    await soon(home, () => !!inHead(home, 'people/one-example.md')?.includes('knows more') && !!inHead(home, 'notes/new.md') && inHead(home, 'notes/goes.md') === null);
    expect([git(home, 'status', '--short'), git(home, 'ls-remote', 'origin')]).toEqual(['?? notes/secret.md\n', remote]);
    expect(git(home, 'log', '-p', '--all')).not.toMatch(/obody else reads this/);
    await save(home, { slug: 'notes/after', text: '# After\n\nOn the Rust engine.\n' });
    await soon(home, () => !!inHead(home, 'notes/after.md'));
    for (const line of git(home, 'log', '--format=%an <%ae>|%cn <%ce>|%s', `${before}..HEAD`).trim().split('\n')) expect(line.split('|').slice(0, 2)).toEqual([OWNER, OWNER]);
    const list = join(home, '.gbrain', 'moved-over', 'waiting.md');
    expect([it.out + it.err, statSync(list).mode & 0o777, readFileSync(list, 'utf8')]).toEqual([expect.stringContaining(list), 0o600, expect.stringContaining('people/one-example')]);
    expect(readFileSync(list, 'utf8')).toContain('Their owner wrote about one.');

    const returned = await back(home);
    expect([returned.code, returned.err]).toEqual([0, expect.any(String)]);
    expect(await proposals(home)).toEqual([{ id: expect.anything(), action: 'lower_page', status: 'pending', slug: 'people/one-example' }]);
    expect([await get(home, 'notes/after'), await get(home, 'notes/new')]).toEqual([expect.stringContaining('On the Rust engine'), expect.stringContaining('while the brain was copied')]);
  }, 300_000);

  test('and the earlier text in the list of what waits leaves the facts alone that came after the edit', async () => {
    const home = await brain(), one = 'people/one-example', list = join(home, '.gbrain', 'moved-over', 'waiting.md');
    const remember = (fact: string) => done(home, ['remember', fact, '--entity', one, '--provenance', 'chat', '--source-id', 'vault', '--json']);
    await remember('One has a boat');
    await save(home, { slug: one, text: (await get(home, one)).replace('Their owner wrote about one.', 'An agent knows more about one.') });
    await remember('One sold the car');
    commit(home, 'people/one-example.md');
    await done(home, ['sync', '--source', 'vault']);
    const it = await over(home, undefined, '--leave-out', 'proposals');
    expect([it.code, it.err]).toEqual([0, expect.any(String)]);
    const before = /^(`{3,})markdown\n([\s\S]*?)\n\1$/m.exec(readFileSync(list, 'utf8'))![2]!;
    await save(home, { slug: one, text: `${before}\n` });
    const now = await get(home, one);
    expect([now.includes('Their owner wrote about one.'), now.includes('An agent knows more'), now.includes('One has a boat'), now.includes('One sold the car')]).toEqual([true, false, true, true]);
  }, 300_000);

  test('and leaves what it saved for certain readers in its file, uncommitted', async () => {
    const home = await brain();
    const listed = (says: string) => `---\ntitle: For Bob\nreadable_by: ["member:bob"]\n---\n\n${says}\n`;
    for (const name of ['listed', 'listed-page', 'listed-still']) write(home, `notes/${name}.md`, listed(`Only Bob reads ${name}.`));
    write(home, 'ruled/one.md', '# Ruled\n\nThe folder says who reads this.\n');
    commit(home, 'notes/listed.md', 'notes/listed-page.md', 'notes/listed-still.md', 'ruled/one.md');
    await done(home, ['sources', 'add', 'diary']);
    await inOld(home, async e => {
      await e.executeRaw("INSERT INTO access_members (id) VALUES ('bob') ON CONFLICT DO NOTHING");
      await e.executeRaw("INSERT INTO access_policy_state (source_id) VALUES ('vault') ON CONFLICT DO NOTHING");
      await e.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('vault', 'r1', 'ruled/', ARRAY['member:bob'], 1)");
      // Another source is the owner's alone, which makes no page of this one his alone.
      await e.updateSourceConfig('diary', { owner_only: true });
    });
    await done(home, ['sync', '--source', 'vault']);
    // Only the page says this: its file was put back since, and the owner says that the page counts.
    await save(home, { slug: 'notes/listed-page', text: listed('Only the page says this, in confidence.') });
    git(home, 'checkout', '-q', '--', 'notes/listed-page.md');
    const before = git(home, 'rev-parse', 'HEAD').trim();
    const it = await overWhile(home, [
      { slug: 'notes/listed', text: listed('Now Bob reads more, in confidence.') },
      { slug: 'notes/listed-new', text: listed('Bob reads something new, in confidence.') },
      { slug: 'ruled/one', text: '# Ruled\n\nNow it says more, in confidence.\n' },
      { slug: 'ruled/new', text: '# Ruled new\n\nIt is new, in confidence.\n' },
      { slug: 'notes/new', text: '# New\n\nEverybody reads this.\n' },
    ], '--limited-as-private', '--where-different', 'page', '--leave-out', 'proposals');
    expect([it.code, it.err]).toEqual([0, expect.any(String)]);
    await save(home, { slug: 'notes/after', text: '# After\n\nOn the Rust engine.\n' });
    await soon(home, () => !!inHead(home, 'notes/new.md'));
    await soon(home, () => !!inHead(home, 'notes/after.md'));
    expect(git(home, 'log', '-p', '--format=%B', `${before}..HEAD`)).not.toMatch(/in confidence|visibility: private/);
    expect(git(home, 'status', '--short')).toBe(' M notes/listed.md\n M ruled/one.md\n?? notes/listed-new.md\n?? notes/secret.md\n?? ruled/new.md\n');
    for (const slug of ['notes/listed', 'notes/listed-new', 'ruled/one', 'ruled/new']) expect([await get(home, slug), readFileSync(join(notes(home), `${slug}.md`), 'utf8')]).toEqual([expect.stringContaining('in confidence'), expect.stringContaining('in confidence')]);
    expect(readFileSync(join(notes(home), 'notes/listed.md'), 'utf8')).toContain('member:bob');
    expect(await get(home, 'notes/listed-page')).toContain('Only the page says this, in confidence.');
    // He goes on with one of them there, and it comes back with its readers.
    await save(home, { slug: 'notes/listed', text: listed('And more, in confidence.') });
    const returned = await back(home);
    expect([returned.code, returned.err]).toEqual([0, expect.any(String)]);
    expect(await inOld(home, e => e.executeRaw<Row>("SELECT slug, page_readers AS readers, folder_rule_ids AS rules FROM pages WHERE slug IN ('notes/listed', 'notes/listed-new', 'ruled/one', 'ruled/new') ORDER BY slug")))
      .toEqual([{ slug: 'notes/listed', readers: ['member:bob'], rules: null }, { slug: 'notes/listed-new', readers: ['member:bob'], rules: null }, { slug: 'ruled/new', readers: null, rules: ['vault:r1'] }, { slug: 'ruled/one', readers: null, rules: ['vault:r1'] }]);
    expect([await get(home, 'notes/listed'), await get(home, 'notes/listed-page')]).toEqual([expect.stringContaining('And more, in confidence.'), expect.stringContaining('Only the page says this, in confidence.')]);
    expect(git(home, 'log', '-p', '--all', '--format=%B')).not.toContain('in confidence');
  }, 300_000);

  test('and leaves a page that has a private fact in its file, so that the fact is still valid after the way back and a sync', async () => {
    const home = await brain(), page = (name: string, says = `About ${name}.`) => `---\ntitle: ${name}\ntype: person\n---\n\n${says}\n\n## Facts\n\n<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | ${name} rows a boat | fact | 1.0 | world | medium | 2026-01-01 |  | test |  |
| 2 | ${name} fears the zeppelin | fact | 0.9 | private | medium | 2026-01-01 |  | test |  |
<!--- gbrain:facts:end -->\n`;
    const facts = () => inOld(home, async e => (await e.executeRaw<Row>("SELECT source_markdown_slug AS slug, expired_at IS NOT NULL AS ended FROM facts WHERE fact LIKE '%zeppelin' ORDER BY 1")).map(f => `${f.slug} ${f.ended ? 'ended' : 'is valid'}`));
    write(home, 'people/differs.md', page('differs'));
    commit(home, 'people/differs.md');
    await done(home, ['sync', '--source', 'vault']);
    await save(home, { slug: 'people/differs', text: page('differs', 'Only the page says this.') });
    git(home, 'checkout', '-q', '--', 'people/differs.md');
    const before = git(home, 'rev-parse', 'HEAD').trim();
    const it = await overWhile(home, [
      { slug: 'people/new', text: page('new') }, { slug: 'people/goes-on', text: page('goes-on') }, { slug: 'people/open', text: about('open', 'Everybody reads this.') },
    ], '--where-different', 'page', '--leave-out', 'proposals');
    expect([it.code, it.err]).toEqual([0, expect.any(String)]);
    await save(home, { slug: 'people/goes-on', text: (await get(home, 'people/goes-on')).replace('About goes-on.', 'It goes on there.') });
    await save(home, { slug: 'notes/after', text: '# After\n\nOn the Rust engine.\n' });
    await soon(home, () => !!inHead(home, 'notes/after.md') && !!inHead(home, 'people/open.md'));
    // For that one its owner said that the page goes to Git.
    expect(git(home, 'diff', '--name-only', `${before}..HEAD`)).toBe('notes/after.md\npeople/differs.md\npeople/open.md\n');
    expect(readFileSync(join(notes(home), 'people/new.md'), 'utf8')).toContain('new fears the zeppelin');
    const returned = await back(home);
    expect([returned.code, returned.err]).toEqual([0, expect.any(String)]);
    const all = ['people/differs is valid', 'people/goes-on is valid', 'people/new is valid'];
    expect(await facts()).toEqual(all);
    await gbrain(home, ['sync', '--source', 'vault']);
    expect(await facts()).toEqual(all);
    expect([await get(home, 'people/differs'), await get(home, 'people/goes-on')]).toEqual([expect.stringContaining('Only the page says this.'), expect.stringContaining('It goes on there.')]);
  }, 300_000);

  test('in a repository whose branches are in a reftable', async () => {
    const home = await brain({ reftable: true });
    expect(git(home, 'rev-parse', '--show-ref-format').trim()).toBe('reftable');
    const it = await over(home);
    expect([it.code, it.err]).toEqual([0, expect.any(String)]);
    await save(home, { slug: 'notes/after', text: '# After\n\nOn the Rust engine.\n' });
    await soon(home, () => !!inHead(home, 'notes/after.md'));
    write(home, 'notes/by-hand.md', '# By hand\n\nThe owner wrote this.\n');
    commit(home, 'notes/by-hand.md');
    await save(home, { slug: 'people/two-example', text: about('two', 'Changed on the Rust engine.') });
    await soon(home, () => !!inHead(home, 'people/two-example.md')?.includes('Changed on the Rust engine.'));
    expect(git(home, 'status', '--short')).toBe('?? notes/secret.md\n');
    git(home, 'fsck', '--strict');
    const returned = await back(home);
    expect([returned.code, returned.err]).toEqual([0, expect.any(String)]);
    expect([await get(home, 'notes/after'), await get(home, 'notes/by-hand'), await get(home, 'people/two-example')]).toEqual([expect.stringContaining('On the Rust engine'), expect.stringContaining('The owner wrote'), expect.stringContaining('Changed on')]);
  }, 300_000);

  test('but not with a file or a deletion that somebody else made or is about to commit', async () => {
    const home = await brain(), bin = join(home, 'stops');
    writeFileSync(bin, `#!/bin/sh\n[ "$1" = compare ] && exit 1\nexec '${PROGRAM}' "$@"\n`, { mode: 0o755 });
    expect((await over(home, bin)).err).toContain('compare stopped');
    for (const it of MEANWHILE) await save(home, it);
    const at = (path: string) => join(notes(home), path), ours = readFileSync(at('notes/new.md'), 'utf8');
    const refuses = async (path: string, change: () => void, undo: () => void) => {
      change();
      const status = git(home, 'status', '--short'), { code, err } = await over(home);
      expect([code, err], path).toEqual([1, expect.stringContaining(`\n  ${path}\n`)]);
      expect(err).not.toMatch(/knows more|wrote about|while the brain was copied\./);
      expect(git(home, 'status', '--short')).toBe(status);
      undo();
    };
    const stage = (path: string) => () => { git(home, 'add', '--', path); }, unstage = (path: string) => () => { git(home, 'reset', '-q', '--', path); };
    await refuses('notes/new.md', stage('notes/new.md'), unstage('notes/new.md'));
    await refuses('notes/new.md', () => { write(home, 'notes/new.md', '# New\n\nHe staged this.\n'); stage('notes/new.md')(); write(home, 'notes/new.md', ours); }, unstage('notes/new.md'));
    await refuses('notes/goes.md', () => { git(home, 'rm', '-q', '--cached', 'notes/goes.md'); }, unstage('notes/goes.md'));
    await refuses('notes/plain.md', () => rmSync(at('notes/plain.md')), () => { git(home, 'restore', '--', 'notes/plain.md'); });
    await refuses('people/two-example.md', () => write(home, 'people/two-example.md', 'By hand.\n'), () => { git(home, 'restore', '--', 'people/two-example.md'); });
    await refuses('notes/new.md', () => write(home, 'notes/new.md', `${ours}\nHe added this.\n`), () => write(home, 'notes/new.md', ours));
    const it = await over(home, undefined, '--json');
    expect([it.code, it.err]).toEqual([0, expect.any(String)]);
    expect(JSON.parse(it.out).waiting).toEqual({ count: 1, list: join(home, '.gbrain', 'moved-over', 'waiting.md') });
    expect(it.out + it.err).not.toMatch(/knows more|wrote about/);
    expect(await get(home, 'notes/new')).toContain('while the brain was copied');
    await soon(home, () => !!inHead(home, 'people/one-example.md')?.includes('knows more') && !!inHead(home, 'notes/new.md') && inHead(home, 'notes/goes.md') === null);
    expect(git(home, 'status', '--short')).toBe('?? notes/secret.md\n');
  }, 300_000);

  test('and leaves a file alone that its owner wrote anew after its page was deleted', async () => {
    const home = await brain(), it = await overWhile(home, MEANWHILE);
    expect([it.code, it.err]).toEqual([0, expect.any(String)]);
    write(home, 'notes/goes.md', '# Goes\n\nHe wrote it anew.\n');
    commit(home, 'notes/goes.md');
    await save(home, { slug: 'notes/after', text: '# After\n\nOn the Rust engine.\n' });
    await soon(home, () => !!inHead(home, 'notes/after.md') && !!inHead(home, 'notes/new.md'));
    for (const until = Date.now() + 30_000; Date.now() < until && !(await get(home, 'notes/goes')).includes('He wrote it anew'); await Bun.sleep(200));
    expect([await get(home, 'notes/goes'), inHead(home, 'notes/goes.md'), git(home, 'status', '--short')]).toEqual([expect.stringContaining('He wrote it anew'), '# Goes\n\nHe wrote it anew.\n', '?? notes/secret.md\n']);
    expect(JSON.parse(await done(home, ['write-conflicts'])).conflicts).toEqual([expect.objectContaining({ request_id: 'copied-gone-vault-0', pages: [expect.objectContaining({ slug: 'notes/goes', held: null, now: '# Goes\n\nHe wrote it anew.\n' })] })]);
    await save(home, { slug: 'notes/goes', text: '# Goes\n\nHe wrote it anew, and an agent went on.\n' });
    await soon(home, () => !!inHead(home, 'notes/goes.md')?.includes('went on'));
    const returned = await back(home);
    expect([returned.code, returned.err]).toEqual([0, expect.any(String)]);
    expect(await get(home, 'notes/goes')).toContain('went on');
  }, 300_000);

  test('but not when a take is purged meanwhile, which must not come back', async () => {
    const home = await brain(), bin = join(home, 'stops');
    writeFileSync(bin, `#!/bin/sh\n[ "$1" = compare ] && exit 1\nexec '${PROGRAM}' "$@"\n`, { mode: 0o755 });
    expect((await over(home, bin)).err).toContain('compare stopped');
    await inOld(home, e => e.executeRaw("INSERT INTO take_purges (source_id, claim_hash) VALUES ('vault', 'made-up')"));
    const { code, out, err } = await over(home);
    expect([code, out + err]).toEqual([1, expect.stringContaining('purged-takes (1 rows)')]);
    await save(home, { slug: 'notes/after', text: '# After\n\nStill the old brain.\n' });
    expect(readFileSync(join(notes(home), 'notes/after.md'), 'utf8')).toContain('Still the old brain');
  }, 300_000);

  test('with everything that is ordinary at once, while an agent saves until the end, and nothing is lost over there or after the way back', async () => {
    addThread(mail, 'aa1', Date.now() - 86_400_000, 'The first message.', 'Kettle');
    people.all = [contact('c1', 'Bob Example', 'bob@example.com')];
    const home = await brain({ reftable: true, google: true }), before = git(home, 'rev-parse', 'HEAD').trim(), remote = git(home, 'ls-remote', 'origin');
    const files = () => (readdirSync(life(home), { recursive: true }) as string[]).filter(f => !/^\.git(\/|$)/.test(f) && statSync(join(life(home), f)).isFile()).sort();
    const letters = files().filter(f => /^mail\/.*\.md$/.test(f));
    expect(letters.length).toBeGreaterThan(1);
    writeFileSync(join(life(home), letters[0]!), `${readFileSync(join(life(home), letters[0]!), 'utf8')}\nThe owner added this by hand.\n`);
    writeFileSync(join(life(home), 'mail', 'mine.txt'), 'Not from Google.\n');
    writeFileSync(join(life(home), 'mail', 'own-note.md'), '# Own note\n\nThe owner put this into the folder of his mail.\n');
    const folder = () => [files().map(f => [f, readFileSync(join(life(home), f), 'utf8')]), ...[['status', '--short', '-uall'], ['log', '--all', '--format=%H']].map(args => gitIn(life(home), home, args))];
    const mailBefore = folder();

    // The old brain made one of a meeting or a contact, and says at the start that it has to be left out.
    const LEAVE = ['--leave-out', 'tasks'], has = new Map<string, string | null>(), facts: string[] = [], failed: string[] = [];
    let saved = 0;
    const day = async (n: number) => {
      const put = async (slug: string, text: string | null) => { const { code, out, err } = await gbrain(home, argsOf({ slug, text }), text ?? ''); if (code === 0) { has.set(slug, text === null ? null : text.trim().split('\n').at(-1)!); saved++; } else failed.push(`${slug}: ${out}${err}`); };
      await put(`agent/note-${n}`, `# Note ${n}\n\nThe agent's note number ${n}.\n`);
      await put('people/three-example', about('three', `The agent knows ${n} things about three.`));
      // One that was refused isn't there to be deleted.
      if (n % 3 === 2 && has.has(`agent/note-${n - 1}`)) await put(`agent/note-${n - 1}`, null);
      if (n === 1) await put('notes/goes', null);
      if (n % 2) return;
      const fact = `Two likes tea number ${n}`, { code, out, err } = await gbrain(home, ['remember', fact, '--entity', 'people/two-example', '--provenance', 'A made-up talk', '--source-id', 'vault']);
      if (code === 0) facts.push(fact); else failed.push(`${fact}: ${out}${err}`);
    };
    let it: Awaited<ReturnType<typeof over>>, n = 0;
    const bin = join(home, 'slow');
    if (url) {
      let isOver = false;
      writeFileSync(bin, `#!/bin/sh\n[ "$1" = compare ] && sleep 20\nexec '${PROGRAM}' "$@"\n`, { mode: 0o755 });
      const moving = over(home, bin, ...LEAVE).finally(() => { isOver = true; });
      while (!isOver) await day(n++);
      it = await moving;
    } else {
      writeFileSync(bin, `#!/bin/sh\n[ "$1" = compare ] && exit 1\nexec '${PROGRAM}' "$@"\n`, { mode: 0o755 });
      for (let i = 0; i < 2; i++) {
        expect((await over(home, bin, ...LEAVE)).err).toContain('compare stopped');
        for (const until = n + 3; n < until;) await day(n++);
      }
      expect(failed).toEqual([]);
      it = await over(home, undefined, ...LEAVE);
    }
    expect([it.code, it.err], failed.join('\n')).toEqual([0, expect.any(String)]);
    // Whatever began in the old brain and found the other one says that it did nothing.
    for (const why of failed) expect(why).toMatch(/moving|moved|closed|engine move|Nothing was read or written/i);
    expect(saved).toBeGreaterThan(5);
    await day(n++);
    const isThere = async () => {
      for (const [slug, text] of has) {
        const { code, out } = await gbrain(home, ['get', slug, '--source', 'vault']);
        expect([slug, code, text === null || out.includes(text)]).toEqual([slug, text === null ? 1 : 0, true]);
      }
      const { out } = await gbrain(home, ['recall', '--entity', 'people/two-example', '--source', 'vault', '--limit', '100', '--json']);
      for (const fact of facts) expect(out).toContain(fact);
    };
    await isThere();
    await soon(home, () => [...has].every(([slug, text]) => (text === null ? inHead(home, `${slug}.md`) === null : !!inHead(home, `${slug}.md`)?.includes(text))));
    expect([git(home, 'status', '--short'), git(home, 'ls-remote', 'origin'), folder()]).toEqual(['?? notes/secret.md\n', remote, mailBefore]);
    expect(git(home, 'log', '-p', '--all')).not.toMatch(/obody else reads this/);
    for (const line of git(home, 'log', '--format=%an <%ae>|%cn <%ce>', `${before}..HEAD`).trim().split('\n')) expect(line).toBe(`${OWNER}|${OWNER}`);
    git(home, 'fsck', '--strict');
    const waited = (await proposals(home)).length;
    const returned = await back(home);
    expect([returned.code, returned.err]).toEqual([0, expect.any(String)]);
    await isThere();
    expect([folder(), (await proposals(home)).length]).toEqual([mailBefore, waited]);
  }, 900_000);

  test('what its owner turned on or off last stays so after each move, both ways', async () => {
    const home = await brain({ google: true });
    const isOn = async () => (JSON.parse(await done(home, ['transcripts', 'archive', 'status', '--json'])) as { enabled: boolean }).enabled;
    const to = (folder: string) => done(home, ['engine', 'move', '--to', join(home, folder), '--leave-out', 'tasks']);
    const turn = (...args: string[]) => done(home, ['transcripts', 'archive', ...args]);
    // Sources without a folder. The time in which an archived one can be restored has passed for two, so the next upkeep would delete them.
    await inOld(home, e => writeRows(e, tx => tx.executeRaw(`INSERT INTO sources (id, name, config) SELECT id, id, jsonb_build_object('federated', id IN ('desk', 'shelf')) FROM unnest(ARRAY['desk', 'shelf', 'diary', 'attic', 'cellar']) id`)));
    for (const id of ['desk', 'shelf', 'diary', 'attic', 'cellar']) await done(home, ['put', 'notes/there', '--source', id], '# There\n\nIt is there.\n');
    await inOld(home, e => writeRows(e, tx => tx.executeRaw("UPDATE sources SET archived = true, archived_at = now() - interval '4 days', archive_expires_at = now() - interval '1 day' WHERE id IN ('attic', 'cellar')")));
    const sources = () => inOld(home, e => e.executeRaw<Row>("SELECT id, archived, archive_expires_at <= now() AS due, config->>'federated' AS open FROM sources WHERE id IN ('desk', 'shelf', 'diary', 'attic', 'cellar', 'loft') ORDER BY id"));

    // Nobody chose anything about chats: they are as each engine has them by itself.
    expect(await isOn()).toBe(true);
    await to('rust');
    expect(await isOn()).toBe(false);
    await turn('off');
    await done(home, ['config', 'set', 'backup.daily', 'false']);
    await done(home, ['config', 'set', 'search.reranker.enabled', 'false']);
    for (const args of [['archive', 'desk'], ['unfederate', 'shelf'], ['federate', 'diary'], ['restore', 'attic'], ['add', 'loft'], ['archive', 'loft']]) await done(home, ['sources', ...args]);
    await done(home, ['sources', 'add', 'mail', '--kind', 'google', '--services', 'gmail', '--redact-credentials']);
    const there = await back(home);
    expect(there.code, there.err).toBe(0);
    expect(await isOn()).toBe(false);
    expect(await done(home, ['config', 'get', 'search.reranker.enabled'])).toContain('false');
    expect(await sources()).toEqual([
      { id: 'attic', archived: false, due: null, open: 'false' }, { id: 'cellar', archived: true, due: true, open: 'false' },
      // It's hidden, and nothing deletes it: there he was told that its pages stay.
      { id: 'desk', archived: true, due: null, open: 'false' }, { id: 'diary', archived: false, due: null, open: 'true' },
      { id: 'loft', archived: true, due: null, open: 'false' }, { id: 'shelf', archived: false, due: null, open: 'false' },
    ]);
    const google = () => inOld(home, e => e.executeRaw("SELECT config->>'g_services' AS services, (SELECT value FROM config WHERE key = 'google.gmail.redact_credentials') AS hides FROM sources WHERE id = 'mail'"));
    expect(await google()).toEqual([{ services: 'gmail', hides: 'true' }]);

    // Over again: what he chose in either is still chosen.
    await to('r2');
    expect(await isOn()).toBe(false);
    expect(await done(home, ['config', 'get', 'backup.daily'])).toContain('false');
    expect(JSON.parse(await done(home, ['sources', 'list', '--json'])).sources.find((s: Row) => s.id === 'desk')).toMatchObject({ archived: true });
    await turn('on', '--source', 'talks');
    expect((await back(home)).code).toBe(0);
    expect(await isOn()).toBe(true);
    expect(await inOld(home, e => e.getConfig('transcripts.archive.source'))).toBe('talks');

    // Turned on in the old brain it goes on over there from the day it got to, and a day that he deleted for good isn't saved again.
    await inOld(home, async e => {
      await e.setConfig('transcripts.archive.backfill_state', JSON.stringify({ done: true, at: '2026-02-01T00:00:00.000Z', through: '2026-02-03' }));
      await e.setConfig('transcripts.archive.pinned_timezone.talks', 'Asia/Tokyo');
      await writeArchiveLedger(e, { source_id: 'talks', harness: 'codex', conversation_key_hash: 'a'.repeat(16), day: '2026-01-02', slug: 'conversations/codex/2026-01-02/chat-aaaaaaaa', deleted: 'purged' });
    });
    await to('r3');
    expect(JSON.parse(await done(home, ['transcripts', 'archive', 'status', '--json']))).toMatchObject({ enabled: true, source_id: 'talks', timezone: 'Asia/Tokyo' });
    expect(JSON.parse(readFileSync(join(home, 'r3', 'chats.json'), 'utf8')).reached).toBe('2026-02-03');
    expect(readFileSync(join(home, 'r3', 'chats.names'), 'utf8')).toBe('talks conversations/codex/2026-01-02/chat-aaaaaaaa\n');
    await turn('off');
    await done(home, ['sources', 'add', 'mail', '--kind', 'google', '--services', 'contacts']);
    const file = join(home, '.gbrain', 'config.json'), onR3 = readFileSync(file, 'utf8'), left = join(home, 'r3', 'moved-back.json');
    await done(home, ['engine', 'back', '--discard']);
    expect(await isOn()).toBe(false);
    expect(await google()).toEqual([{ services: 'contacts', hides: 'true' }]);
    // Stopped when the old brain was open and had none of that yet, it does the rest when it's run again. Once it has ended, what was chosen here since stays.
    writeFileSync(left, JSON.stringify({ given_up: true, unfinished: true }));
    for (const on of [false, true]) {
      writeFileSync(file, onR3);
      await inOld(home, e => e.setConfig('transcripts.archive.enabled', 'true'));
      await done(home, ['engine', 'back', '--discard']);
      expect([await isOn(), JSON.parse(readFileSync(left, 'utf8'))]).toEqual([on, { given_up: true }]);
    }

    // A zone that isn't any doesn't stop a move, and the one of the first run over there is the one here afterwards.
    await inOld(home, async e => { await e.setConfig('transcripts.archive.source', 'chats'); await e.setConfig('transcripts.archive.timezone', 'Mars/Olympus'); });
    await turn('on');
    await to('r4');
    expect(JSON.parse(await done(home, ['transcripts', 'archive', 'status', '--json']))).toMatchObject({ enabled: true, source_id: 'chats', timezone: null });
    await turn('run');
    const { timezone } = JSON.parse(await done(home, ['transcripts', 'archive', 'status', '--json'])) as { timezone: string };
    await turn('off');
    await done(home, ['sources', 'add', 'mail', '--kind', 'google', '--services', 'gmail']);
    const onRust = readFileSync(file, 'utf8'), [was, closes] = await inOld(home, async e => [await readClosed(e), await e.executeRaw<{ sql: string }>("SELECT pg_get_triggerdef(oid) AS sql FROM pg_trigger WHERE tgname LIKE 'gbrain_closed%'")] as const);
    expect((await back(home)).code).toBe(0);
    // As if it had been stopped when everything was back but for this. The old brain is still closed then.
    writeFileSync(file, onRust);
    await inOld(home, async e => {
      await e.setConfig('transcripts.archive.enabled', 'true');
      await e.updateSourceConfig('mail', { g_services: 'contacts' });
      await markClosed(e, { ...was!, state: 'returning' }, null);
      for (const { sql } of closes) await e.executeRaw(sql);
    });
    expect((await back(home)).code).toBe(0);
    expect([await isOn(), (await google())[0]]).toEqual([false, { services: 'gmail', hides: 'true' }]);
    expect([typeof timezone, await inOld(home, e => e.getConfig('transcripts.archive.pinned_timezone.chats'))]).toEqual(['string', timezone]);
  }, 900_000);
});
