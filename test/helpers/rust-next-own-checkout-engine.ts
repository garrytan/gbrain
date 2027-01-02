/**
 * `gbrain engine move` and `gbrain engine back` for a brain whose notes are in a Git repository of their owner's.
 *
 * 1. Protects: the owner's repository. Moving, coming back and syncing leave its files, its history and its remote as they were, no private page gets into
 *    a commit, and nothing that he wrote is lost or decided for him.
 * 2. Fails when: a commit, a push or a changed file appears that nobody asked for, the old brain writes there after the move, a page that was made private
 *    is open again, or a page that differs from its file is moved without a word.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BringOver } from '../../src/commands/engine-bring-over.ts';
import { isSame, type Copied } from '../../src/commands/engine-copy.ts';
import { lookAtCheckouts, ownFolders } from '../../src/core/brain-copy/own-checkouts.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { purgeDeletedPagesCoordinated } from '../../src/core/persistence/purge-deleted.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { withEnv } from './with-env.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'oc-')));
const homes: string[] = [];
type Row = Record<string, any>;

async function gbrain(home: string, args: string[], stdin = '', killAfter?: number, program = PROGRAM) {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...rest, HOME: home, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword', GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1', GBRAIN_RUST_NEXT_BIN: program }, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const kill = killAfter === undefined ? undefined : setTimeout(() => p.kill('SIGKILL'), killAfter);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(kill);
  return { out, err, code };
}
async function done(home: string, args: string[], stdin = ''): Promise<string> {
  const { out, err, code } = await gbrain(home, args, stdin);
  expect(code, `gbrain ${args.join(' ')}\n${out}\n${err}`).toBe(0);
  return out;
}
const put = (home: string, slug: string, text: string) => done(home, ['put', slug, '--force', '--source', 'vault'], text);
const get = async (home: string, slug: string) => (await done(home, ['get', slug, '--source', 'vault'])).replace(/^\[gbrain\].*\n/gm, '');
const notes = (home: string) => join(home, 'notes');
const git = (home: string, ...args: string[]) => {
  const p = Bun.spawnSync(['git', '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', '-C', notes(home), ...args]);
  expect(p.exitCode, `git ${args.join(' ')}\n${p.stderr.toString()}`).toBe(0);
  return p.stdout.toString();
};
/** All that anybody could see of the repository, and what its remote has. */
const repository = (home: string) => ({ status: git(home, 'status', '--short'), log: git(home, 'log', '--all', '--format=%H %D'), files: git(home, 'ls-files', '-s'), remote: git(home, 'ls-remote', 'origin') });
const write = (home: string, path: string, text: string) => { mkdirSync(dirname(join(notes(home), path)), { recursive: true }); writeFileSync(join(notes(home), path), text); };
const commit = (home: string, ...paths: string[]) => { git(home, 'add', '--', ...paths); git(home, 'commit', '-qm', 'By hand', '--', ...paths); };
const configOf = (home: string) => JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as Row;
async function inOld<T>(home: string, what: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = url ? new PostgresEngine() : new PGLiteEngine(), config = configOf(home);
  await engine.connect(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: (config.moved_from ?? config).database_path });
  try { return await withEngineScope(engine, () => what(engine)); } finally { await engine.disconnect(); }
}
const pagesOf = (home: string) => inOld(home, e => e.executeRaw<Row>("SELECT slug, compiled_truth AS text, source_path AS path, frontmatter->>'visibility' = 'private' AS private FROM pages WHERE source_id = 'vault' AND deleted_at IS NULL ORDER BY slug"));
/** A save over a page that came from the owner's own file leaves a proposal, and the owner says that it may stay behind. */
const over = (home: string, ...more: string[]) => gbrain(home, ['engine', 'move', '--to', join(home, 'rust'), '--leave-out', 'proposals', ...more]);
const back = (home: string, ...more: string[]) => gbrain(home, ['engine', 'back', ...more]);
const moves = async (home: string) => { const { code, err } = await over(home); expect([code, err]).toEqual([0, expect.any(String)]); };
const returns = async (home: string) => { const { code, err } = await back(home); expect([code, err]).toEqual([0, expect.any(String)]); };
const sync = (home: string, ...more: string[]) => done(home, ['sync', '--source', 'vault', ...more]);
async function soon(home: string, ask: () => boolean, seconds = 90): Promise<void> {
  for (const until = Date.now() + seconds * 1000; Date.now() < until; await Bun.sleep(100)) if (ask()) return;
  expect(ask(), git(home, 'log', '--stat') + git(home, 'status')).toBe(true);
}
/** The old brain commits for ten seconds before a command ends, and what is left then waits for the next command. */
async function oldCommits(home: string, ask: () => boolean): Promise<void> {
  for (const until = Date.now() + 90_000; !ask() && Date.now() < until;) await done(home, ['sources', 'writer', 'status', 'vault', '--json']);
  expect(ask(), git(home, 'log', '--stat') + git(home, 'status')).toBe(true);
}
const SECRET = '---\nvisibility: private\n---\n# Secret\n\nNobody else reads this.\n';

async function brain(): Promise<string> {
  const home = join(root, `h${homes.length + 1}`);
  homes.push(home);
  mkdirSync(notes(home), { recursive: true });
  writeFileSync(join(home, '.gitconfig'), '[user]\nname = alice\nemail = alice@example.com\n');
  if (url) {
    const engine = new PostgresEngine();
    await engine.connect({ engine: 'postgres', database_url: url });
    try { await engine.executeRaw('DROP SCHEMA public CASCADE'); await engine.executeRaw('CREATE SCHEMA public'); } finally { await engine.disconnect(); }
  }
  Bun.spawnSync(['git', 'init', '-q', '--bare', '-b', 'main', join(home, 'remote.git')]);
  git(home, 'init', '-q', '-b', 'main');
  write(home, 'people/alice-example.md', '---\ntitle: Alice\ntype: person\ndate: 2026-01-02\nscore: 1.0\ntags: [a, b]\n---\n\nAlice works at Acme.\n\n<!-- timeline -->\n\n- 2026-01-01 | Met.\n');
  write(home, 'notes/plain.md', '# Plain\n\nNo fields here. See [[people/alice-example]].\n');
  write(home, 'notes/quoted.md', '---\ntitle: "Quoted: yes"\naliases:\n  - q\nnested:\n  a: 1\n---\nText\r\nwith CRLF\r\n');
  write(home, 'notes/closes.md', '# Closes\n\nSoon only one person reads this.\n');
  write(home, 'notes/goes.md', '# Goes\n\nIt will be deleted.\n');
  write(home, 'notes/reply.md', '---\ntitle: Re: lunch\ntype: note\n---\n# Lunch\n\nAt noon.\n');
  write(home, 'README.md', '# About\n');
  write(home, 'pics/a.png', 'x');
  git(home, 'add', '-A');
  git(home, 'commit', '-qm', 'First');
  git(home, 'remote', 'add', 'origin', join(home, 'remote.git'));
  git(home, 'push', '-qu', 'origin', 'main');
  await done(home, ['init', ...(url ? ['--url', url] : ['--pglite']), '--no-embedding', '--non-interactive']);
  for (let i = 1; (await gbrain(home, ['sources', 'add', 'vault', '--path', notes(home)])).code !== 0; i++) { expect(i).toBeLessThan(10); await Bun.sleep(1000); }
  await sync(home);
  await put(home, 'notes/secret', SECRET);
  await put(home, 'notes/opens', SECRET.replace('# Secret', '# Opens'));
  expect(git(home, 'status', '--short')).toBe('?? notes/opens.md\n?? notes/secret.md\n');
  return home;
}

describe.skipIf(!PROGRAM)('a brain whose notes are in the owner\'s own repository', () => {
  afterAll(() => {
    for (const home of homes) Bun.spawnSync([PROGRAM, 'stop', join(home, 'rust')]);
    rmSync(root, { recursive: true, force: true });
  });

  test('goes over, back and syncs, and the repository is as it was', async () => {
    const home = await brain(), before = repository(home), pages = await pagesOf(home);
    const there = await over(home);
    expect([there.code, there.err]).toEqual([0, expect.any(String)]);
    expect(there.out).toContain(`vault goes on in ${notes(home)}, on the branch main`);
    expect(there.out).toContain('vault/README.md');
    expect(await get(home, 'notes/plain')).toContain('No fields here.');
    expect(await get(home, 'notes/secret')).toContain('Nobody else reads this.');
    expect(repository(home)).toEqual(before);
    const again = await back(home);
    expect([again.code, again.err]).toEqual([0, expect.any(String)]);
    expect(repository(home)).toEqual(before);
    expect(await pagesOf(home)).toEqual(pages);
    await sync(home);
    expect(repository(home)).toEqual(before);
    expect(await pagesOf(home)).toEqual(pages);
    expect((await over(home, '--where-different', 'page')).code).toBe(1);
    rmSync(join(home, 'rust'), { recursive: true });
    await moves(home);
    expect(repository(home)).toEqual(before);
  }, 300_000);

  test('takes what is saved there into the owner\'s branch without pushing it, and brings it back without touching a file', async () => {
    const home = await brain(), before = repository(home);
    await moves(home);
    await put(home, 'people/alice-example', '---\ntitle: Alice\ntype: person\ndate: 2026-01-02\nscore: 1.0\ntags: [a, b]\n---\n\nAlice works at Acme, still.\n\n<!-- timeline -->\n\n- 2026-01-01 | Met.\n');
    await put(home, 'notes/new', '# New\n\nA new one.\n');
    await put(home, 'notes/new-secret', SECRET.replace('# Secret', '# New secret'));
    await put(home, 'notes/closes', '---\nvisibility: private\n---\n# Closes\n\nNow only one person reads this.\n');
    await put(home, 'notes/opens', '---\nvisibility: world\n---\n# Opens\n\nEverybody reads this.\n');
    await done(home, ['delete', 'notes/goes', '--force', '--source', 'vault']);
    write(home, 'notes/by-hand.md', '# By hand\n\nThe owner wrote this.\n');
    commit(home, 'notes/by-hand.md');
    await soon(home, () => git(home, 'show', 'HEAD:notes/opens.md').includes('Everybody') && !git(home, 'ls-files').includes('notes/goes.md'));
    for (let i = 0; i < 50 && !(await gbrain(home, ['get', 'notes/by-hand', '--source', 'vault'])).out.includes('The owner'); i++) await Bun.sleep(200);
    const there = repository(home);
    expect([there.status, there.remote]).toEqual(['?? notes/secret.md\n', before.remote]);
    expect(git(home, 'log', '-p', '--all')).not.toMatch(/Nobody else reads this|Now only one person/);
    expect(git(home, 'merge-base', 'HEAD', before.log.split(' ')[0]!).trim()).toBe(before.log.split(' ')[0]!);

    const home2 = await back(home);
    expect([home2.code, home2.err]).toEqual([0, expect.any(String)]);
    // What the old brain does with every private page: its file is there and in no commit.
    const now = { ...there, status: ' M notes/closes.md\n?? notes/new-secret.md\n?? notes/secret.md\n' };
    expect(repository(home)).toEqual(now);
    const pages = await pagesOf(home);
    expect(pages.map(p => [p.slug, p.private === true])).toEqual([['notes/by-hand', false], ['notes/closes', true], ['notes/new', false], ['notes/new-secret', true], ['notes/opens', false], ['notes/plain', false], ['notes/quoted', false], ['notes/reply', false], ['notes/secret', true], ['people/alice-example', false]]);
    expect(pages.map(p => p.path)).toEqual(pages.map(p => `${p.slug}.md`));
    const text = (slug: string) => pages.find(p => p.slug === slug)!.text as string;
    expect([text('people/alice-example'), text('notes/opens'), text('notes/by-hand')]).toEqual([expect.stringContaining('Acme, still.'), expect.stringContaining('Everybody'), expect.stringContaining('The owner')]);
    expect(await done(home, ['sources', 'git-gap', 'vault'])).not.toMatch(/database_ahead|git_ahead|worktree_only/);
    for (const how of [[], ['--full']]) {
      const said = await gbrain(home, ['sync', '--source', 'vault', ...how]);
      expect([said.code, said.out + said.err]).toEqual([0, expect.not.stringContaining('Held ')]);
      expect(await pagesOf(home)).toEqual(pages);
      expect(repository(home)).toEqual(now);
    }
    // The old brain goes on with these files as if it had written them.
    await put(home, 'notes/new', '# New\n\nSaved here again.\n');
    expect(readFileSync(join(notes(home), 'notes/new.md'), 'utf8')).toContain('Saved here again.');
    write(home, 'notes/by-hand.md', '# By hand\n\nThe owner changed this.\n');
    commit(home, 'notes/by-hand.md');
    const said = await gbrain(home, ['sync', '--source', 'vault']);
    expect([said.code, said.out + said.err]).toEqual([0, expect.not.stringContaining('Held ')]);
    expect((await pagesOf(home)).find(p => p.slug === 'notes/by-hand')!.text).toContain('changed this');
  }, 300_000);

  test('brings back pages whose files changed places or got another name in the owner\'s own commits', async () => {
    const home = await brain();
    await moves(home);
    const said = async (slug: string, text: string) => { for (let i = 0; i < 50 && !(await gbrain(home, ['get', slug, '--source', 'vault'])).out.includes(text); i++) await Bun.sleep(200); expect(await get(home, slug)).toContain(text); };
    git(home, 'mv', 'notes/plain.md', 'aside');
    git(home, 'mv', 'notes/quoted.md', 'notes/plain.md');
    git(home, 'mv', 'aside', 'notes/quoted.md');
    git(home, 'mv', 'notes/goes.md', 'notes/went.md');
    git(home, 'commit', '-qm', 'Other names');
    await said('notes/quoted', 'No fields here.');
    await said('notes/plain', 'with CRLF');
    await said('notes/went', 'It will be deleted.');
    // One after the other, so that the pages themselves have each other's names afterwards.
    for (const [from, to, says] of [['people/alice-example', 'notes/aside', 'Alice works'], ['notes/closes', 'people/alice-example', 'Soon only one'], ['notes/aside', 'notes/closes', 'Alice works']] as const) {
      git(home, 'mv', `${from}.md`, `${to}.md`);
      git(home, 'commit', '-qm', 'Another name');
      await said(to, says);
    }
    const ids = () => inOld(home, e => e.executeRaw<Row>("SELECT id, slug FROM pages WHERE source_id = 'vault' AND deleted_at IS NULL ORDER BY id")), were = new Map((await ids()).map(p => [p.slug, p.id]));
    const before = repository(home);
    await returns(home);
    expect(repository(home)).toEqual(before);
    expect(new Map((await ids()).map(p => [p.slug, p.id])).get('notes/closes')).toBe(were.get('people/alice-example')!);
    expect(await get(home, 'notes/goes')).toContain('It will be deleted.');
    const pages = await pagesOf(home), text = (slug: string) => pages.find(p => p.slug === slug)?.text;
    expect([text('notes/quoted'), text('notes/plain'), text('notes/closes'), text('people/alice-example'), text('notes/goes')]).toEqual(['No fields here.', 'with CRLF', 'Alice works', 'Soon only one', undefined].map(x => x && expect.stringContaining(x)));
    expect(pages.map(p => p.path)).toEqual(pages.map(p => `${p.slug}.md`));
    expect(await done(home, ['sources', 'git-gap', 'vault'])).not.toMatch(/database_ahead|git_ahead|worktree_only/);
    await sync(home);
    expect([await pagesOf(home), repository(home)]).toEqual([pages, before]);
  }, 300_000);

  test('leaves a file alone that another page has by now, when the one before was made private', async () => {
    const home = await brain();
    await moves(home);
    const said = async (slug: string, text: string) => { for (let i = 0; i < 50 && !(await gbrain(home, ['get', slug, '--source', 'vault'])).out.includes(text); i++) await Bun.sleep(200); expect(await get(home, slug)).toContain(text); };
    git(home, 'mv', 'notes/goes.md', 'notes/went.md');
    git(home, 'commit', '-qm', 'Another name');
    await said('notes/went', 'It will be deleted.');
    write(home, 'notes/goes.md', '# Goes\n\nAnother page has this name.\n');
    commit(home, 'notes/goes.md');
    await said('notes/goes', 'Another page');
    await put(home, 'notes/went', '---\nvisibility: private\n---\n# Went\n\nNow only one person reads this.\n');
    const before = repository(home);
    await returns(home);
    expect(readFileSync(join(notes(home), 'notes/goes.md'), 'utf8')).toBe('# Goes\n\nAnother page has this name.\n');
    const now = repository(home);
    expect(now).toEqual({ ...before, status: ` M notes/went.md\n${before.status}` });
    const pages = await pagesOf(home), one = (slug: string) => { const p = pages.find(p => p.slug === slug)!; return [p.text, p.private === true]; };
    expect([one('notes/goes'), one('notes/went')]).toEqual([[expect.stringContaining('Another page'), false], [expect.stringContaining('only one person'), true]]);
    await sync(home);
    expect([await pagesOf(home), repository(home)]).toEqual([pages, now]);
  }, 300_000);

  test('never writes over a file that somebody changed by hand, and asks which counts when a save waited for it', async () => {
    const home = await brain(), file = (path: string) => readFileSync(join(notes(home), path), 'utf8');
    write(home, 'notes/opens.md', `${SECRET}\nThe owner added this and saved it nowhere.\n`);
    await moves(home);
    write(home, 'notes/plain.md', '# Plain\n\nThe owner is still writing this.\n');
    await put(home, 'notes/opens', '---\nvisibility: world\n---\n# Opens\n\nEverybody reads this.\n');
    await put(home, 'notes/plain', '# Plain\n\nSaved on the Rust engine.\n');
    await put(home, 'notes/new', '# New\n\nA new one.\n');
    await soon(home, () => git(home, 'ls-files').includes('notes/new.md'));
    expect([file('notes/opens.md'), file('notes/plain.md')]).toEqual([expect.stringContaining('saved it nowhere'), expect.stringContaining('still writing')]);
    const { out, err } = await back(home);
    expect(file('notes/plain.md')).toContain('still writing');
    // This brain writes a file for that page, and keeps what was in it.
    const kept = /\S*moved-back\/vault\/notes\/opens\S*/.exec(out + err)?.[0];
    expect(readFileSync(kept!, 'utf8')).toContain('saved it nowhere');
    commit(home, 'notes/plain.md');
    const said = await gbrain(home, ['sync', '--source', 'vault']);
    expect(said.out + said.err).toContain('Held ');
    expect((await pagesOf(home)).find(p => p.slug === 'notes/plain')!.text).toContain('Saved on the Rust engine.');
  }, 300_000);

  test('a page that the old brain is about to commit doesn\'t keep it from moving, and is committed before it does and pushed after it', async () => {
    const home = await brain();
    const { admin_state: state } = JSON.parse(await done(home, ['sources', 'writer', 'status', 'vault', '--json'])) as { admin_state: string };
    await done(home, ['sources', 'writer', 'git-durability', 'vault', '--enable', '--admin-intent', 'writer_git_durability', '--expected-state', state]);
    await put(home, 'notes/early', '# Early\n\nIt is committed.\n');
    await oldCommits(home, () => ['notes/early.md', 'notes/secret.md'].every(path => git(home, 'ls-files').includes(path)));
    // The next saves wait for their commit, as they do in a brain with much to do. One has let other saves go first.
    await inOld(home, async e => {
      await e.executeRaw("CREATE FUNCTION later() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind = 'git' THEN NEW.next_attempt_at = now() + interval '25 seconds'; IF NEW.data->>'slug' = 'notes/late' THEN NEW.error_code = 'publication_pending'; END IF; END IF; RETURN NEW; END $$");
      await e.executeRaw('CREATE TRIGGER later BEFORE INSERT ON persistence_effects FOR EACH ROW EXECUTE FUNCTION later()');
    });
    await put(home, 'notes/late', '# Late\n\nIt waits for its commit.\n');
    await put(home, 'notes/early', '# Early\n\nIt was changed, and waits too.\n');
    expect(git(home, 'status', '--short', 'notes')).toBe(' M notes/early.md\n?? notes/late.md\n');
    await done(home, ['delete', 'notes/goes', '--source', 'vault', '--expected-revision', JSON.parse(await done(home, ['get', 'notes/goes', '--source-id', 'vault', '--json'])).revision]);
    const remote = () => git(home, 'ls-remote', 'origin', 'main').split('\t')[0], had = remote();
    await moves(home);
    // The Rust engine looks first whether somebody took anything out of the remote.
    expect(remote()).toBe(had);
    expect([git(home, 'show', 'HEAD:notes/early.md'), git(home, 'show', 'HEAD:notes/late.md')]).toEqual([expect.stringContaining('waits too'), expect.stringContaining('waits for its commit')]);
    expect([await get(home, 'notes/late'), await get(home, 'notes/early')]).toEqual([expect.stringContaining('waits for its commit'), expect.stringContaining('waits too')]);
    expect(git(home, 'ls-files')).not.toContain('notes/goes.md');
    await put(home, 'notes/there', '# There\n\nSaved on the Rust engine.\n');
    await soon(home, () => git(home, 'ls-files').includes('notes/there.md') && remote() === git(home, 'rev-parse', 'HEAD').trim(), 90);
    // What nobody is going to commit keeps it from moving, as before.
    await returns(home);
    write(home, 'notes/early.md', '# Early\n\nBy hand.\n');
    expect(await over(home)).toMatchObject({ code: 1, err: expect.stringContaining("aren't committed as they are:\n  notes/early.md") });
  }, 300_000);

  test('goes on pushing when the old brain pushed', async () => {
    const home = await brain();
    const { admin_state: state } = JSON.parse(await done(home, ['sources', 'writer', 'status', 'vault', '--json'])) as { admin_state: string };
    await done(home, ['sources', 'writer', 'git-durability', 'vault', '--enable', '--admin-intent', 'writer_git_durability', '--expected-state', state]);
    // No sync makes a page of this, so none has to read it first.
    write(home, 'AGENTS.md', '# For agents\n');
    commit(home, 'AGENTS.md');
    await put(home, 'notes/pushed', '# Pushed\n\nThe old brain pushes.\n');
    const pushed = () => git(home, 'ls-remote', 'origin', 'main').split('\t')[0] === git(home, 'rev-parse', 'HEAD').trim();
    // The ones from before are committed in their own time.
    await oldCommits(home, () => ['notes/pushed.md', 'notes/secret.md'].every(path => git(home, 'ls-files').includes(path)) && pushed());
    // The old brain commits a file for a forgotten fact, which is no page and which no sync has to read first.
    const said = JSON.parse(await done(home, ['remember', 'Alice sails on Sundays', '--entity', 'people/alice-example', '--provenance', 'chat', '--source-id', 'vault', '--json']));
    await done(home, ['forget', String(said.id), '--source', 'vault', '--json']);
    await oldCommits(home, () => git(home, 'ls-files').includes('.gbrain/withdrawals/'));
    const before = repository(home), there = await over(home);
    expect([there.code, there.out, there.err]).toEqual([0, expect.stringContaining('committed there and pushed, as before'), expect.any(String)]);
    expect(repository(home)).toEqual(before);
    await put(home, 'notes/new', '# New\n\nA new one.\n');
    await put(home, 'notes/secret', SECRET.replace('Nobody', 'Still nobody'));
    await soon(home, () => git(home, 'ls-files').includes('notes/new.md') && pushed(), 90);
    // The old brain commits private pages too when it commits. The Rust engine doesn't.
    expect([git(home, 'show', 'HEAD:notes/secret.md'), git(home, 'log', '-p', '--all')]).toEqual([expect.stringContaining('Nobody else'), expect.not.stringContaining('Still nobody')]);
    const now = git(home, 'rev-parse', 'HEAD').trim();
    await returns(home);
    await put(home, 'notes/last', '# Last\n\nThe old brain pushes again.\n');
    await oldCommits(home, () => git(home, 'ls-files').includes('notes/last.md') && git(home, 'show', 'HEAD:notes/secret.md').includes('Still nobody') && pushed());
    git(home, 'merge-base', '--is-ancestor', now, 'HEAD');
  }, 300_000);

  test('comes back while somebody commits, and reads that commit afterwards', async () => {
    const home = await brain();
    await moves(home);
    await put(home, 'notes/there', '# There\n\nSaved on the Rust engine.\n');
    await soon(home, () => git(home, 'ls-files').includes('notes/there.md'));
    // After what changed there and before all that there is, long enough for an engine that still follows the repository.
    const slow = join(home, 'slow');
    writeFileSync(slow, `#!/bin/bash
[ "$1" = back ] || exec '${PROGRAM}' "$@"
while IFS= read -r line; do
  [[ "$line" == '{"held"'* ]] && asked=1
  if [[ "$line" == '{"pages"'* && -n "$asked" && ! -e '${notes(home)}/notes/late.md' ]]; then
    cd '${notes(home)}' && printf '# Late\\n\\nCommitted meanwhile.\\n' > notes/late.md && git add notes/late.md && git commit -qm 'By hand' -- notes/late.md && sleep 4
  fi
  printf '%s\\n' "$line"
done | '${PROGRAM}' "$@"
`, { mode: 0o755 });
    const { code, err } = await gbrain(home, ['engine', 'back'], '', undefined, slow);
    expect([code, err]).toEqual([0, expect.any(String)]);
    expect(git(home, 'log', '-1', '--format=%s').trim()).toBe('By hand');
    await sync(home);
    expect([await get(home, 'notes/late'), await get(home, 'notes/there')]).toEqual([expect.stringContaining('Committed meanwhile.'), expect.stringContaining('Saved on the Rust engine.')]);
  }, 200_000);

  test('brings back once more when its owner commits meanwhile what a save waited for, so both changes arrive or the save is named', async () => {
    for (const same of [false, true]) {
      const home = await brain(), plain = join(notes(home), 'notes/plain.md');
      await put(home, 'notes/plain', '# Plain\n\nFirst line.\n\nBetween them.\n\nLast line.\n');
      commit(home, 'notes/plain.md');
      await sync(home);
      await moves(home);
      const before = readFileSync(plain, 'utf8');
      writeFileSync(plain, before.replace('First line.', 'First line, by hand.'));
      await put(home, 'notes/plain', before.replace(same ? 'First line.' : 'Last line.', 'By the agent.'));
      const slow = join(home, 'slow');
      writeFileSync(slow, `#!/bin/bash
[ "$1" = back ] || exec '${PROGRAM}' "$@"
while IFS= read -r line; do
  [[ "$line" == '{"changed"'* ]] && git -C '${notes(home)}' commit -qm 'By hand' -- notes/plain.md >/dev/null
  printf '%s\\n' "$line"
done | '${PROGRAM}' "$@"
`, { mode: 0o755 });
      const { code, err } = await gbrain(home, ['engine', 'back'], '', undefined, slow);
      expect([code, err]).toEqual([0, expect.stringContaining('brings back once more')]);
      await sync(home);
      const page = await get(home, 'notes/plain');
      expect([page.includes('First line, by hand.'), page.includes('By the agent.')]).toEqual([true, !same]);
      const aside = join(home, '.gbrain/moved-back');
      if (same) expect([err, readdirSync(aside, { recursive: true }).filter(f => String(f).endsWith('.md')).map(f => readFileSync(join(aside, String(f)), 'utf8')).join()]).toEqual([expect.stringContaining('notes/plain'), expect.stringContaining('By the agent.')]);
      expect(git(home, 'show', 'HEAD:notes/plain.md')).toContain('First line, by hand.');
    }
  }, 300_000);

  test('commits on the way back what had to wait because Git was busy, and names what it couldn\'t', async () => {
    for (const stays of [false, true]) {
      const home = await brain(), lock = join(notes(home), '.git', 'index.lock');
      await moves(home);
      writeFileSync(lock, '');
      await put(home, 'notes/plain', `# Plain\n\nChanged while Git was busy: ${stays}.\n`);
      await put(home, `notes/new-${stays}`, '# New\n\nMade while Git was busy.\n');
      if (!stays) await done(home, ['delete', 'notes/goes', '--force', '--source', 'vault']);
      const slow = join(home, `frees-${stays}`);
      writeFileSync(slow, `#!/bin/bash
[ "$1" = back ] || exec '${PROGRAM}' "$@"
while IFS= read -r line; do
  [[ "$line" == '{"${stays ? 'never' : 'changed'}"'* ]] && rm -f '${lock}'
  printf '%s\\n' "$line"
done | '${PROGRAM}' "$@"
`, { mode: 0o755 });
      const { code, err } = await gbrain(home, ['engine', 'back'], '', undefined, slow);
      rmSync(lock, { force: true });
      expect([code, err]).toEqual([0, expect.stringContaining(`the pages in this brain have it: notes/new-${stays}.md${stays ? ', notes/plain.md' : ''}.`)]);
      // This brain writes the file of a new page itself, and its owner commits it, as always here.
      expect(readFileSync(join(notes(home), `notes/new-${stays}.md`), 'utf8')).toContain('Made while Git was busy.');
      expect(await get(home, 'notes/plain')).toContain(`Git was busy: ${stays}`);
      if (stays) continue;
      expect([git(home, 'show', 'HEAD:notes/plain.md'), git(home, 'ls-files', 'notes/goes.md'), git(home, 'status', '--short', '-uno')]).toEqual([expect.stringContaining('Git was busy: false'), '', '']);
      commit(home, 'notes/new-false.md');
      await sync(home);
      expect(await get(home, 'notes/plain')).toContain('Git was busy: false');
    }
  }, 300_000);

  test('comes back with a program, and lets a gbrain go back, from before one of them could ask again', async () => {
    const home = await brain(), plain = join(notes(home), 'notes/plain.md'), folder = join(home, 'rust');
    await put(home, 'notes/plain', '# Plain\n\nFirst line.\n\nBetween them.\n\nLast line.\n');
    commit(home, 'notes/plain.md');
    await sync(home);
    await moves(home);
    const before = readFileSync(plain, 'utf8');
    writeFileSync(plain, before.replace('First line.', 'First line, by hand.'));
    await put(home, 'notes/plain', before.replace('Last line.', 'By the agent.'));
    // Such a program doesn't say that it can, and refuses what it doesn't know.
    const older = join(home, 'older');
    writeFileSync(older, `#!/bin/bash
[ "$1" = back ] || exec '${PROGRAM}' "$@"
while IFS= read -r line; do
  [[ "$line" == '{"done"'* && "$line" != '{"done":{}}' ]] && { echo 'a line can not be read: unknown field' >&2; exit 1; }
  printf '%s\\n' "$line"
done | '${PROGRAM}' "$@" | sed -u 's/,"can_ask_again":true//; s/"can_ask_again":true,//'
exit \${PIPESTATUS[0]}
`, { mode: 0o755 });
    Bun.spawnSync([PROGRAM, 'stop', folder]);
    // Such a gbrain doesn't ask again. So it gets the end, or that brain would go on taking saves beside the old one.
    const p = Bun.spawn([PROGRAM, 'back', folder], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' }), said = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    while (!text.includes('\n')) { const { value, done: isOver } = await said.read(); if (isOver) break; text += value; }
    commit(home, 'notes/plain.md');
    p.stdin.write('{"done":{}}\n');
    await p.stdin.end();
    for (let next = await said.read(); !next.done; next = await said.read()) text += next.value;
    expect([await p.exited, text.trim().split('\n').at(-1)]).toEqual([0, expect.stringContaining('"moved_back":true')]);
    rmSync(join(folder, 'moved-back.json'));
    const { code, err } = await gbrain(home, ['engine', 'back'], '', undefined, older);
    expect([code, err]).toEqual([0, expect.any(String)]);
    expect(await get(home, 'notes/plain')).toContain('By the agent.');
  }, 300_000);


  test('lets its owner choose the page when sync held the file because the page had changed', async () => {
    const home = await brain();
    await done(home, ['config', 'set', 'sync.write_through', 'false']);
    await put(home, 'notes/plain', '# Plain\n\nOnly the page says this.\n');
    write(home, 'notes/plain.md', '# Plain\n\nOnly the file says this.\n');
    commit(home, 'notes/plain.md');
    const held = await gbrain(home, ['sync', '--source', 'vault']);
    expect(`${held.out}${held.err}`).toContain('Held notes/plain.md: file_drift');
    const asks = await over(home);
    expect([asks.code, asks.err]).toEqual([1, expect.stringContaining('Choose one rule for all of them.')]);
    expect(asks.err).not.toContain('older than they are');
    const page = await over(home, '--where-different', 'page');
    expect([page.code, page.err]).toEqual([0, expect.any(String)]);
    expect(await get(home, 'notes/plain')).toContain('Only the page says this.');
  }, 300_000);


  test('brings back once more when Git was busy at the start and a save went there only at the end, on top of what its owner committed', async () => {
    for (const same of [false, true]) {
      const home = await brain(), plain = join(notes(home), 'notes/plain.md'), lock = join(notes(home), '.git', 'index.lock');
      await put(home, 'notes/plain', '# Plain\n\nFirst line.\n\nBetween them.\n\nLast line.\n');
      commit(home, 'notes/plain.md');
      await sync(home);
      await moves(home);
      const before = readFileSync(plain, 'utf8');
      writeFileSync(plain, before.replace('First line.', 'First line, by hand.'));
      await put(home, 'notes/plain', before.replace(same ? 'First line.' : 'Last line.', 'By the agent.'));
      Bun.spawnSync([PROGRAM, 'stop', join(home, 'rust')]);
      commit(home, 'notes/plain.md');
      writeFileSync(lock, '');
      const slow = join(home, 'slow');
      writeFileSync(slow, `#!/bin/bash
[ "$1" = back ] || exec '${PROGRAM}' "$@"
while IFS= read -r line; do
  [[ "$line" == '{"held"'* ]] && rm -f '${lock}'
  printf '%s\\n' "$line"
done | '${PROGRAM}' "$@"
`, { mode: 0o755 });
      const { code, err } = await gbrain(home, ['engine', 'back'], '', undefined, slow);
      expect([code, err]).toEqual([0, expect.stringContaining('brings back once more')]);
      expect((await sync(home))).not.toContain('file_drift');
      const page = await get(home, 'notes/plain');
      expect([page.includes('First line, by hand.'), page.includes('By the agent.'), git(home, 'show', 'HEAD:notes/plain.md').includes('First line, by hand.')]).toEqual([true, !same, true]);
      if (same) expect(err).toContain('vault/notes/plain: a save of it was set aside');
    }
  }, 300_000);

  test('a link whose table is taken out of its page is gone after the way back too, and one that never had a row stays', async () => {
    const home = await brain();
    for (const [from, to] of [['notes/plain', 'notes/goes'], ['notes/closes', 'notes/goes']] as const) await done(home, ['call', 'add_link', JSON.stringify({ from, to, link_type: 'discusses', source_id: 'vault' })]);
    const without = (path: string) => { const at = join(notes(home), path), text = readFileSync(at, 'utf8'); expect(text).toContain('## Links'); writeFileSync(at, `${text.slice(0, text.indexOf('## Links')).trimEnd()}\n`); };
    without('notes/closes.md');
    commit(home, 'notes/plain.md', 'notes/closes.md');
    await sync(home);
    const from = async () => (JSON.parse(await done(home, ['backlinks', 'notes/goes', '--source', 'vault', '--json'])) as Row[]).map(l => l.from_slug).sort();
    const was = await from();
    expect(was).toContain('notes/plain');
    await moves(home);
    without('notes/plain.md');
    commit(home, 'notes/plain.md');
    await sync(home);
    expect(await from()).toEqual(was.filter(x => x !== 'notes/plain'));
    await returns(home);
    expect(await from()).toEqual(was.filter(x => x !== 'notes/plain'));
  }, 300_000);

  test('a note that isn\'t UTF-8 and came in after the move keeps nobody from going back, and neither does a deleted one', async () => {
    const home = await brain();
    await moves(home);
    for (const name of ['stays', 'left']) { write(home, `notes/${name}.md`, ''); writeFileSync(join(notes(home), `notes/${name}.md`), Buffer.from(`# ${name}\n\nPerch\xe9 no.\n`, 'latin1')); }
    commit(home, 'notes/stays.md', 'notes/left.md');
    await sync(home);
    git(home, 'rm', '-q', 'notes/left.md');
    git(home, 'commit', '-qm', 'Gone');
    await sync(home);
    const { code, err } = await back(home);
    expect([code, err]).toEqual([0, expect.stringContaining('vault/notes/stays')]);
    expect(await get(home, 'notes/stays')).toContain('Perch\uFFFD no.');
    expect((await pagesOf(home)).map(p => p.slug)).not.toContain('notes/left');
  }, 300_000);

  test('facts of a page that lost its table before the move are still valid after the way back, when it got a new one there', async () => {
    const home = await brain(), about = (fact: string) => ['remember', fact, '--entity', 'people/alice-example', '--provenance', 'chat', '--source-id', 'vault', '--visibility', 'world'];
    for (const fact of ['Alice likes tea.', 'Alice works nights.']) await done(home, about(fact));
    await put(home, 'people/alice-example', '---\ntitle: Alice\ntype: person\n---\n\nAlice works at Acme.\n');
    commit(home, 'people/alice-example.md');
    await sync(home);
    const valid = () => inOld(home, async e => (await e.executeRaw<Row>("SELECT fact FROM facts WHERE source_markdown_slug = 'people/alice-example' AND expired_at IS NULL ORDER BY fact")).map(f => f.fact));
    expect(await valid()).toEqual(['Alice likes tea.', 'Alice works nights.']);
    await moves(home);
    await done(home, about('Alice lives in Tavira.'));
    await soon(home, () => git(home, 'show', 'HEAD:people/alice-example.md').includes('Tavira'));
    const { code, out, err } = await back(home), all = ['Alice likes tea.', 'Alice lives in Tavira.', 'Alice works nights.'];
    expect([code, err]).toEqual([0, expect.not.stringContaining('has ended')]);
    expect([await valid(), out]).toEqual([all, expect.stringContaining('gbrain embed --stale --facts --source vault')]);
    await sync(home, '--full');
    expect(await valid()).toEqual(all);
    write(home, 'people/alice-example.md', readFileSync(join(notes(home), 'people/alice-example.md'), 'utf8').replace('at Acme', 'at Widget'));
    commit(home, 'people/alice-example.md');
    await gbrain(home, ['sync', '--source', 'vault']);
    expect(await valid()).toEqual(all);
  }, 300_000);

  test('a second way back keeps what the first one kept', async () => {
    const home = await brain(), aside = join(home, '.gbrain', 'moved-back'), words = (at: string) => readdirSync(at, { recursive: true }).map(String).filter(f => f.endsWith('.md')).map(f => readFileSync(join(at, f), 'utf8')).join('\n');
    const there = async (text: string, more: string[]) => {
      await moves(home);
      for (const slug of ['notes/nul', ...more]) await done(home, ['put', slug, '--force'], `# It\n\n${text}\n`);
      await returns(home);
      Bun.spawnSync([PROGRAM, 'stop', join(home, 'rust')]);
      rmSync(join(home, 'rust'), { recursive: true });
    };
    await there('The first text.', ['notes/aux']);
    expect(words(aside)).toContain('The first text.');
    await there('The second text.', []);
    expect(words(aside)).toContain('The first text.');
    expect(readFileSync(join(aside, 'default', 'notes', 'nul.md'), 'utf8')).toContain('The second text.');
    expect(words(aside)).toContain('notes/aux:');
  }, 300_000);

  test('a take that was replaced names its own successor after the way back, and the number of a removed one stays free', async () => {
    const home = await brain(), head = '<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n', foot = '<!--- gbrain:takes:end -->\n';
    const row = (n: number, claim: string, who = 'world', source = '') => `| ${n} | ${claim} | take | ${who} | 0.7 | 2026-01 | ${source} |\n`;
    const page = (...rows: string[]) => `# Desk\n\n## Takes\n\n${head}${rows.join('')}${foot}`;
    await put(home, 'notes/ferry', page(row(1, 'It stops in November'), row(2, 'It is slow'), row(3, 'It is cheap'), row(4, 'The timetable gets shorter', 'people/orla-example')));
    await put(home, 'notes/kiosk', page(row(1, 'It opens at nine'), row(2, 'It sells ice'), row(3, 'It is red')));
    await done(home, ['takes', 'remove', 'notes/kiosk', '--row', '3']);
    commit(home, 'notes/ferry.md', 'notes/kiosk.md');
    await sync(home);
    await moves(home);
    await put(home, 'notes/ferry', page(row(1, '~~It stops in November~~', 'world', 'superseded by #4'), row(2, 'It is slow'), row(3, 'It is cheap'), row(4, 'It stops in December')));
    await put(home, 'notes/kiosk', `${page(row(1, 'It opens at nine'), row(2, 'It sells ice'), row(3, 'It is blue'))}\nMore.\n`);
    await returns(home);
    const takes = (slug: string) => inOld(home, async e => (await e.executeRaw<Row>('SELECT t.row_num AS n, t.claim, t.source FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 ORDER BY 1', [slug])).map(t => `${t.n} ${t.claim}${/superseded/.test(t.source ?? '') ? ` (${t.source})` : ''}`));
    expect(await takes('notes/ferry')).toEqual(['1 It stops in November (superseded by #5)', '2 It is slow', '3 It is cheap', '4 The timetable gets shorter', '5 It stops in December']);
    expect(await takes('notes/kiosk')).toEqual(['1 It opens at nine', '2 It sells ice', '4 It is blue']);
  }, 300_000);

  test('a file that is no page, committed and read while another repository is looked at, is no reason to ask for a sync', async () => {
    const home = await brain(), archive = join(home, 'archive');
    mkdirSync(archive);
    writeFileSync(join(archive, 'old.md'), '# Old\n\nFrom before.\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-qm', 'First']]) expect(Bun.spawnSync(['git', '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', '-C', archive, ...args]).exitCode).toBe(0);
    await done(home, ['sources', 'add', 'archive', '--path', archive]);
    await done(home, ['sync', '--source', 'archive']);
    await inOld(home, async e => {
      const read: Promise<unknown>[] = [], looked: string[] = [];
      const found = await lookAtCheckouts(e, await ownFolders(e), undefined, line => {
        looked.push(/^Holding the pages of (\w+)/.exec(line)?.[1] ?? line);
        if (looked.at(-1) !== 'archive') return;
        write(home, 'README.md', '# About it\n');
        commit(home, 'README.md');
        const head = git(home, 'rev-parse', 'HEAD').trim();
        // What a sync of it notes, which only its own publication may.
        read.push(e.transaction(async tx => {
          await tx.executeRaw('SET LOCAL session_replication_role = replica');
          await tx.executeRaw("UPDATE sources SET last_commit = $1 WHERE id = 'vault'", [head]);
        }));
      }, 'open');
      await Promise.all(read);
      expect([looked, found.checkouts.map(c => c.source)]).toEqual([['archive', 'vault'], ['archive', 'vault']]);
    });
  }, 200_000);

  for (const before of ['nothing', 'a page that was deleted', 'one that was erased, of which a copy stays']) test(`comes back a second time when a page of the first try has another name by now, and ${before} had its name before the move`, async () => {
    const home = await brain();
    if (before !== 'nothing') {
      await put(home, 'notes/new', '# New\n\nThe one before.\n');
      await done(home, ['delete', 'notes/new', '--force', '--source', 'vault']);
      git(home, 'clean', '-fdq', 'notes/new.md');
    }
    const kept = () => inOld(home, e => e.executeRaw<Row>('SELECT slug, data->>\'compiled_truth\' AS text FROM kept_pages k JOIN kept_page_rows r ON r.kept_id = k.id AND r.tbl = \'pages\''));
    if (before.includes('copy')) await withEnv({ GBRAIN_HOME: home }, () => inOld(home, e => purgeDeletedPagesCoordinated(e, 0, { allowBulkPurge: true })));
    const copies = await kept();
    expect(copies.length).toBe(before.includes('copy') ? 1 : 0);
    const { code: went, err: why } = await gbrain(home, ['engine', 'move', '--to', join(home, 'rust'), '--leave-out', 'proposals,kept-pages']);
    expect([went, why]).toEqual([0, expect.any(String)]);
    await put(home, 'notes/new', '# New\n\nA new one.\n');
    await put(home, 'notes/nul', '# Nul\n\nWindows can\'t have a file of this name.\n');
    await soon(home, () => git(home, 'ls-files').includes('notes/new.md'));
    const said = JSON.parse(await done(home, ['remember', 'Alice likes tea', '--entity', 'people/alice-example', '--provenance', 'chat', '--source-id', 'vault', '--json'])) as Row;
    await done(home, ['forget', String(said.id), '--source', 'vault', '--json']);
    const first = await back(home, '--only-if-same');
    expect([first.code, first.err]).toEqual([1, expect.stringContaining('vault/notes/nul')]);
    expect((await pagesOf(home)).map(p => p.slug)).toContain('notes/new');
    git(home, 'mv', 'notes/new.md', 'notes/called-otherwise.md');
    git(home, 'commit', '-qm', 'Another name');
    await sync(home);
    expect(await get(home, 'notes/called-otherwise')).toContain('A new one.');
    const { code, err } = await back(home);
    expect([code, err]).toEqual([0, expect.not.stringContaining('called-otherwise')]);
    const now = (await pagesOf(home)).filter(p => /new|called/.test(p.slug));
    expect(now).toEqual([{ slug: 'notes/called-otherwise', text: '# New\n\nA new one.', path: 'notes/called-otherwise.md', private: null }]);
    expect(await inOld(home, e => e.executeRaw<Row>("SELECT slug FROM page_purges UNION ALL SELECT slug FROM pages WHERE slug = 'notes/new' AND deleted_at IS NULL"))).toEqual([]);
    expect(await kept()).toEqual(copies);
  }, 300_000);

  test('reads and saves pages whose fields only a repair makes readable', async () => {
    const home = await brain(), odd = { 'at.md': 'title: @home tasks', 'draft.md': 'title: [Draft] Plan', 'reply-to.md': 'in-reply-to: Re: budget', 'nick.md': 'title: "Nick" Last', 'rent.md': 'title: `code` review\nCall about: Rent: May' };
    for (const [name, head] of Object.entries(odd)) write(home, `notes/odd-${name}`, `---\n${head}\n---\n# Odd\n\nAs it was.\n`);
    commit(home, 'notes');
    await sync(home);
    const before = repository(home), pages = await pagesOf(home), titles = () => inOld(home, e => e.executeRaw<Row>("SELECT slug, title, frontmatter FROM pages WHERE slug LIKE 'notes/odd%' ORDER BY slug")), was = await titles();
    expect(was.map(p => p.slug)).toHaveLength(5);
    await moves(home);
    write(home, 'notes/odd-at.md', '---\ntitle: @home tasks\n---\n# Odd\n\nChanged by hand.\n');
    commit(home, 'notes/odd-at.md');
    await sync(home);
    expect(await get(home, 'notes/odd-at')).toContain('Changed by hand.');
    for (const slug of ['notes/odd-draft', 'notes/odd-reply-to', 'notes/odd-nick', 'notes/odd-rent']) await put(home, slug, (await get(home, slug)).replace('As it was.', 'Changed on the Rust engine.'));
    await returns(home);
    const now = await pagesOf(home), changed = (p: Row): Row => ({ ...p, text: String(p.text).replace(/Changed .*/, 'As it was.') });
    expect(now.map(changed)).toEqual(pages as Row[]);
    expect(now.filter(p => p.text.includes('Changed'))).toHaveLength(5);
    expect((await titles()).map(({ frontmatter: { trust_tier: _, ...frontmatter }, ...p }) => ({ ...p, frontmatter }) as Row)).toEqual(was as Row[]);
    expect(git(home, 'log', '--format=%H', '--all')).toContain(before.log.split(' ')[0]!);
  }, 300_000);

  test('what somebody took out of the remote stays out, before the move, on the Rust engine and after the way back', async () => {
    // `elsewhere`: only another worktree of the repository noted what the remote had.
    for (const when of ['before', 'there', 'unknown', 'elsewhere']) {
      const code = when === 'unknown' ? 'remote_unknown' : 'remote_replaced';
      const home = await brain();
      const { admin_state: state } = JSON.parse(await done(home, ['sources', 'writer', 'status', 'vault', '--json'])) as { admin_state: string };
      await done(home, ['sources', 'writer', 'git-durability', 'vault', '--enable', '--admin-intent', 'writer_git_durability', '--expected-state', state]);
      const remote = () => git(home, 'ls-remote', 'origin', 'main').split('\t')[0], pushed = () => remote() === git(home, 'rev-parse', 'HEAD').trim();
      const takeOut = () => {
        const old = git(home, 'rev-parse', 'HEAD').trim();
        git(home, 'push', '-q', '--force', 'origin', `${old}~1:refs/heads/main`);
        // As if it had happened on another machine.
        git(home, 'update-ref', 'refs/remotes/origin/main', old);
      };
      if (when === 'before') { await put(home, 'notes/gone', '# Gone\n\nTaken out.\n'); await oldCommits(home, () => git(home, 'ls-files').includes('notes/gone.md') && pushed()); takeOut(); }
      if (when === 'unknown' || when === 'elsewhere') {
        write(home, 'notes/gone.md', '# Gone\n\nTaken out.\n');
        commit(home, 'notes/gone.md');
        const mine = git(home, 'rev-parse', 'HEAD').trim();
        git(home, 'push', '-q');
        await sync(home);
        git(home, 'push', '-q', '--force', 'origin', `${mine}~1:refs/heads/main`);
        await inOld(home, async e => { await e.executeRaw("UPDATE sources SET config = config - 'upstream_baseline'"); await e.executeRaw('DELETE FROM persistence_worktree_refreshes'); });
        for (const ref of ['refs/remotes/origin/main', ...git(home, 'for-each-ref', '--format=%(refname)', 'refs/gbrain', 'refs/worktree/gbrain').split('\n').filter(Boolean)]) git(home, 'update-ref', '-d', ref);
        rmSync(join(notes(home), '.git/logs/refs/remotes/origin'), { recursive: true, force: true });
        if (when === 'elsewhere') git(home, 'update-ref', 'refs/gbrain/had/origin/main', mine);
      }
      let is = remote();
      expect((await over(home)).code).toBe(0);
      if (when === 'there') { await put(home, 'notes/gone', '# Gone\n\nTaken out.\n'); await soon(home, () => git(home, 'ls-files').includes('notes/gone.md') && pushed(), 90); takeOut(); is = remote(); }
      await put(home, 'notes/later', '# Later\n\nSaved since.\n');
      const status = async () => (await gbrain(home, ['sources', 'status'])).out;
      for (let i = 0; i < 90 && !(await status()).includes(code); i++) await Bun.sleep(1000);
      expect(await status()).toContain(code);
      const doctor = JSON.parse((await gbrain(home, ['doctor', '--json'])).out) as { checks: Array<{ name: string; status: string; message: string }> };
      expect(doctor.checks.find(c => c.name === 'rust_files')).toMatchObject({ status: 'warn', message: expect.stringContaining(when === 'unknown' ? 'git pull --no-rebase' : 'git rebase --onto') });
      expect([remote(), await get(home, 'notes/gone')]).toEqual([is, expect.stringContaining('Taken out.')]);
      if (when === 'there') expect((await back(home, '--discard')).code).toBe(0); else await returns(home);
      const refused = await gbrain(home, ['sources', 'refresh', 'vault']);
      expect([refused.code === 0, refused.err + refused.out, remote()]).toEqual([false, expect.stringContaining('its history was rewritten'), is]);
      await put(home, 'notes/last', '# Last\n\nSaved in the old brain.\n');
      const waits = () => inOld(home, e => e.executeRaw<Row>("SELECT 1 FROM persistence_effects WHERE kind = 'git' AND (error_code = 'upstream_rewritten' OR data->'parked'->0->>'error_code' = 'upstream_rewritten')"));
      for (let i = 0; i < 30 && !(await waits()).length; i++) await Bun.sleep(1000);
      expect([when, (await waits()).length > 0, remote()]).toEqual([when, true, is]);
    }
  }, 900_000);

  test('names pages that differ from their file, changes nothing, and takes one rule for all of them', async () => {
    const home = await brain();
    // The old brain saved this one and its file was put back since. The other one was changed in Git, and the old brain keeps its own.
    await put(home, 'notes/plain', '# Plain\n\nOnly the page says this.\n');
    git(home, 'checkout', '-q', '--', 'notes/plain.md');
    const before = repository(home), pages = await pagesOf(home);
    const asks = await over(home);
    expect([asks.code, asks.err]).toEqual([1, expect.stringContaining('vault/notes/plain')]);
    expect(asks.err).toContain('--where-different');
    expect(asks.err).not.toContain('Closing the brain');
    expect([repository(home), await pagesOf(home), existsSync(join(home, 'rust'))]).toEqual([before, pages, false]);
    const page = await over(home, '--where-different', 'page');
    expect([page.code, page.out, page.err]).toEqual([0, expect.stringContaining('1 pages say something else than their file, and count'), expect.any(String)]);
    expect(await get(home, 'notes/plain')).toContain('Only the page says this.');
    await soon(home, () => git(home, 'show', 'HEAD:notes/plain.md').includes('Only the page says this.'));
    expect(git(home, 'log', '--format=%H').trim().split('\n')).toHaveLength(2);
    await returns(home);
    expect((await pagesOf(home)).find(p => p.slug === 'notes/plain')!.text).toContain('Only the page');
  }, 300_000);

  test('keeps the new pages of a db_only folder out of Git, however gbrain.yml spells its name', async () => {
    const home = await brain();
    write(home, 'gbrain.yml', 'storage:\n  db_only:\n    - "Meeting Notes/"\n    - "R&D/Café"\n    - library/\n');
    commit(home, 'gbrain.yml');
    git(home, 'push', '-q');
    await sync(home);
    await moves(home);
    const kept = ['meeting-notes/new', 'rd/cafe/new', 'library/new'];
    for (const slug of kept) await put(home, slug, '# New\n\nOnly in the brain.\n');
    await put(home, 'meeting-notes-of-others/new', '# New\n\nIn another folder.\n');
    await put(home, 'meeting-notes/new', '# New\n\nOnly in the brain, and changed.\n');
    await soon(home, () => git(home, 'ls-files').includes('meeting-notes-of-others/new.md'));
    // Whatever waited before this one had its turn.
    await put(home, 'notes/last', '# Last\n');
    await soon(home, () => git(home, 'ls-files').includes('notes/last.md'));
    expect(git(home, 'log', '-p', '--all')).not.toContain('Only in the brain');
    for (const slug of kept) expect(await get(home, slug)).toContain('Only in the brain');
    await returns(home);
    await sync(home);
    expect(git(home, 'log', '-p', '--all')).not.toContain('Only in the brain');
    expect((await pagesOf(home)).filter(p => kept.includes(p.slug))).toHaveLength(kept.length);
  }, 300_000);

  test('keeps a db_only folder out of Git that gbrain.yml names only after the move, also the pages Git has, and nothing of it is lost on the way back', async () => {
    const home = await brain();
    write(home, 'raw/old.md', '# Old\n\nEverybody reads this.\n');
    write(home, 'raw/goes.md', '# Goes\n\nEverybody reads this too.\n');
    commit(home, 'raw');
    git(home, 'push', '-q');
    await sync(home);
    await moves(home);
    await put(home, 'raw/before', '# Before\n\nSaved before the folder was named.\n');
    await soon(home, () => git(home, 'ls-files').includes('raw/before.md'));
    // The engine runs, and isn't told.
    write(home, 'gbrain.yml', 'storage:\n  db_only:\n    - raw/\n');
    await put(home, 'raw/new', '# New\n\nOnly in the brain.\n');
    await put(home, 'raw/old', '# Old\n\nEverybody reads this. Only in the brain.\n');
    await put(home, 'raw/gone', '# Gone\n\nOnly in the brain.\n');
    await done(home, ['delete', 'raw/gone', '--force', '--source', 'vault']);
    const last = async (slug: string) => {
      await put(home, slug, '# Last\n');
      await soon(home, () => git(home, 'ls-files').includes(`${slug}.md`));
    };
    await last('notes/last');
    Bun.spawnSync([PROGRAM, 'stop', join(home, 'rust')]);
    await put(home, 'raw/new', '# New\n\nOnly in the brain, and changed.\n');
    await last('notes/very-last');
    expect(git(home, 'log', '-p', '--all')).not.toContain('Only in the brain');
    expect((await gbrain(home, ['get', 'raw/gone', '--source', 'vault'])).out).not.toContain('Only in the brain');
    // Nobody can tell which folders these are, so everything waits.
    write(home, 'gbrain.yml', 'storage:\n  db_only: [raw/,\n    media/]\n');
    await put(home, 'media/new', '# New\n\nOnly in the brain.\n');
    await put(home, 'notes/waits', '# Waits\n');
    await Bun.sleep(3000);
    expect(git(home, 'ls-files')).not.toContain('notes/waits.md');
    expect((await gbrain(home, ['doctor', '--json'])).out).toContain('db_only_unclear');
    expect((await gbrain(home, ['sources', 'status', 'vault'])).out).toContain('db_only_unclear');
    write(home, 'gbrain.yml', 'storage:\n  db_only:\n    - raw/\n    - media/\n');
    await last('notes/at-last');
    expect(git(home, 'ls-files')).toContain('notes/waits.md');
    // Taken out of Git as gbrain says it: the pages stay.
    git(home, 'rm', '-q', '--cached', 'raw/goes.md');
    git(home, 'commit', '-qm', 'Out of Git');
    await last('notes/the-end');
    const kept = { 'raw/new': 'and changed', 'raw/old': 'Only in the brain', 'media/new': 'Only in the brain', 'raw/goes': 'Everybody reads this too', 'raw/before': 'Saved before' };
    for (const [slug, text] of Object.entries(kept)) expect(await get(home, slug), slug).toContain(text);
    const returned = await back(home);
    expect([returned.code, returned.err]).toEqual([0, expect.not.stringContaining('Git was busy')]);
    await sync(home);
    for (const [slug, text] of Object.entries(kept)) expect((await pagesOf(home)).find(p => p.slug === slug)?.text, slug).toContain(text);
    expect(git(home, 'log', '-p', '--all')).not.toContain('Only in the brain');
  }, 300_000);

  test('commits a page that counts once, and what is taken out of it afterwards stays out when the engine starts again', async () => {
    const home = await brain(), line = 'Only the page says this.';
    await put(home, 'notes/plain', `${await get(home, 'notes/plain')}\n${line}\n`);
    git(home, 'checkout', '-q', '--', 'notes/plain.md');
    expect((await over(home, '--where-different', 'page')).code).toBe(0);
    await get(home, 'notes/plain');
    await soon(home, () => git(home, 'show', 'HEAD:notes/plain.md').includes(line));
    await put(home, 'notes/plain', (await get(home, 'notes/plain')).replace(`\n${line}\n`, ''));
    await soon(home, () => !git(home, 'show', 'HEAD:notes/plain.md').includes(line));
    Bun.spawnSync([PROGRAM, 'stop', join(home, 'rust')]);
    await put(home, 'notes/last', '# Last\n');
    await soon(home, () => git(home, 'ls-files').includes('notes/last.md'));
    expect(await get(home, 'notes/plain')).not.toContain(line);
    expect(git(home, 'show', 'HEAD:notes/plain.md')).not.toContain(line);
    expect(git(home, 'log', '--format=%s').split('\n').filter(l => l === 'Copy the pages from another brain')).toHaveLength(1);
    await returns(home);
    await sync(home);
    expect((await pagesOf(home)).find(p => p.slug === 'notes/plain')!.text).not.toContain(line);
  }, 300_000);

  /** Two files in Git that make the same page. The old brain keeps the first one and says so. */
  async function twoFiles(home: string) {
    write(home, 'notes/Quux Note.md', '# Quux\n\nThe page is made of this file.\n');
    commit(home, 'notes/Quux Note.md');
    await sync(home);
    write(home, 'notes/quux-note.md', '# Another\n\nThis file is no page.\n');
    commit(home, 'notes/quux-note.md');
    await sync(home);
    expect((await pagesOf(home)).find(p => p.slug === 'notes/quux-note')!.path).toBe('notes/Quux Note.md');
    await moves(home);
  }

  test('brings a page back with its own file when another file makes the same page', async () => {
    const home = await brain();
    await twoFiles(home);
    await put(home, 'notes/quux-note', '# Quux\n\nSaved on the Rust engine.\n');
    await soon(home, () => git(home, 'show', 'HEAD:notes/Quux Note.md').includes('Saved on the Rust engine.'));
    const before = repository(home), own = { path: 'notes/Quux Note.md', text: expect.stringContaining('Saved on the Rust engine.') };
    await returns(home);
    const page = async () => (await pagesOf(home)).find(p => p.slug === 'notes/quux-note');
    expect(await page()).toMatchObject(own);
    await sync(home);
    expect(await page()).toMatchObject(own);
    expect(repository(home)).toEqual(before);
  }, 300_000);

  test('leaves a committed file alone when its page got another name, a new one began there and another file makes the same page', async () => {
    const home = await brain();
    const says = async (slug: string, text: string) => {
      for (let i = 0; i < 50 && !(await gbrain(home, ['get', slug, '--source', 'vault'])).out.includes(text); i++) await Bun.sleep(200);
      expect(await get(home, slug)).toContain(text);
    };
    await twoFiles(home);
    git(home, 'mv', 'notes/Quux Note.md', 'notes/Zed Note.md');
    git(home, 'commit', '-qm', 'Another name');
    await says('notes/zed-note', 'The page is made of this file.');
    write(home, 'notes/Quux Note.md', '# Quux\n\nA new note of the owner.\n');
    commit(home, 'notes/Quux Note.md');
    await says('notes/quux-note', 'A new note of the owner.');
    const before = repository(home);
    await returns(home);
    expect(existsSync(join(notes(home), 'notes/Quux Note.md'))).toBe(true);
    expect(repository(home)).toEqual(before);
    await sync(home);
    expect(repository(home)).toEqual(before);
    const pages = await pagesOf(home);
    expect(pages.find(p => p.slug === 'notes/quux-note')).toMatchObject({ path: 'notes/Quux Note.md', text: expect.stringContaining('A new note of the owner.') });
    expect(pages.find(p => p.slug === 'notes/zed-note')).toMatchObject({ path: 'notes/Zed Note.md', text: expect.stringContaining('The page is made of this file.') });
  }, 300_000);

  test('doesn\'t let an older page count over a file that sync couldn\'t take in', async () => {
    const home = await brain();
    write(home, 'notes/plain.md', '# Plain\n\nThe owner knows more now.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source |\n|---|---|---|---|---|---|---|---|---|\n| 1 | too short |\n<!--- gbrain:facts:end -->\n');
    commit(home, 'notes/plain.md');
    await gbrain(home, ['sync', '--source', 'vault']);
    expect((await pagesOf(home)).find(p => p.slug === 'notes/plain')!.text).toContain('No fields here.');
    const before = repository(home), page = await over(home, '--where-different', 'page');
    expect([page.code, page.err]).toEqual([1, expect.stringMatching(/couldn't take in, so their pages are older than they are:\n {2}notes\/plain\.md\n {2}gbrain sources status vault/)]);
    expect([repository(home), existsSync(join(home, 'rust'))]).toEqual([before, false]);
    expect(page.err).not.toContain('Closing the brain');
    // Somebody who saves while a sync reads makes such a hold, and the next sync takes it away, which is no reason to stop before the copy.
    await inOld(home, e => e.executeRaw(`UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,code}', '"concurrent_write"') WHERE completed_keys->0->>'path' = 'notes/plain.md' AND completed_keys->0 ? 'code'`));
    const later = await over(home, '--where-different', 'page');
    expect([later.code, later.err]).toEqual([1, expect.stringMatching(/Closing the brain for saves[^]*couldn't take in, so their pages are older than they are:\n {2}notes\/plain\.md/)]);
  }, 300_000);

  test('leaves the owner\'s file and page as they are when a private fact beside them was replaced, and says so', async () => {
    const home = await brain();
    const about = ['--entity', 'notes/plain', '--provenance', 'chat', '--visibility', 'private', '--source-id', 'vault'];
    await done(home, ['remember', 'The plain is dry', ...about]);
    git(home, 'checkout', '-q', '--', 'notes/plain.md');
    const page = await over(home, '--where-different', 'page');
    expect([page.code, page.err]).toEqual([0, expect.any(String)]);
    const facts = JSON.parse(await done(home, ['recall', '--entity', 'notes/plain', '--source', 'vault', '--json'])).facts as Row[];
    await done(home, ['remember', 'The plain is wet', ...about, '--replaces', String(facts.find(f => f.fact === 'The plain is dry')!.id)]);
    await soon(home, () => git(home, 'show', 'HEAD:notes/plain.md').includes('## Facts'));
    const said = readFileSync(join(notes(home), 'notes/plain.md'), 'utf8'), stays = await back(home, '--only-if-same');
    expect([stays.code, stays.err]).toEqual([1, expect.stringContaining('vault/notes/plain: its facts table here still has what was replaced on the Rust engine: "The plain is dry"')]);
    await returns(home);
    expect([readFileSync(join(notes(home), 'notes/plain.md'), 'utf8'), git(home, 'show', 'HEAD:notes/plain.md')]).toEqual([said, said]);
    expect(git(home, 'log', '-p', '--all')).not.toContain('The plain is');
    expect((await inOld(home, e => e.executeRaw<Row>("SELECT fact, visibility FROM facts WHERE expired_at IS NULL AND fact LIKE 'The plain is%'")))).toEqual([{ fact: 'The plain is wet', visibility: 'private' }]);
  }, 300_000);

  test('lets the file count when the owner says so, and finds its text at once', async () => {
    const home = await brain();
    await put(home, 'notes/plain', '# Plain\n\nOnly the page says this.\n');
    git(home, 'checkout', '-q', '--', 'notes/plain.md');
    const before = repository(home);
    const file = await over(home, '--where-different', 'file');
    expect([file.code, file.out, file.err]).toEqual([0, expect.stringContaining('1 files say something else than their page, and count'), expect.any(String)]);
    for (let i = 0; i < 50 && !(await get(home, 'notes/plain')).includes('No fields here.'); i++) await Bun.sleep(200);
    expect(await get(home, 'notes/plain')).toContain('No fields here.');
    expect(repository(home)).toEqual(before);
    await returns(home);
    expect((await pagesOf(home)).find(p => p.slug === 'notes/plain')!.text).toContain('No fields here.');
    expect(repository(home)).toEqual(before);

    // Gone over again and back without what was saved there: the commits are the owner's, and he is told of them.
    rmSync(join(home, 'rust'), { recursive: true });
    await moves(home);
    await put(home, 'notes/new', '# New\n\nA new one.\n');
    await soon(home, () => git(home, 'ls-files').includes('notes/new.md'));
    const there = repository(home), without = await back(home, '--discard');
    expect([without.code, without.out]).toEqual([0, expect.stringContaining('stays there, and the next gbrain sync reads it')]);
    expect([repository(home), (await pagesOf(home)).some(p => p.slug === 'notes/new')]).toEqual([there, false]);
    await sync(home);
    expect((await pagesOf(home)).find(p => p.slug === 'notes/new')!.text).toContain('A new one.');
  }, 300_000);

  test('stops before anything is closed when a file isn\'t committed, read or on a branch, and says what to do', async () => {
    const home = await brain();
    const refused = async (says: string) => {
      const before = repository(home), it = await over(home);
      expect([it.code, it.err]).toEqual([1, expect.stringContaining(says)]);
      expect(it.err).not.toContain('Closing the brain');
      // Naming a private page's file to be committed would publish it.
      expect(it.err).not.toContain('notes/secret.md');
      expect(repository(home)).toEqual(before);
    };
    await put(home, 'notes/new', '# New\n\nIn no commit.\n');
    await refused('notes/new.md');
    // Agents go on while the owner commits what was named.
    await put(home, 'notes/meanwhile', '# Meanwhile\n\nSaved by an agent.\n');
    await refused('notes/new.md');
    expect((await over(home)).err).not.toContain('notes/meanwhile');
    commit(home, 'notes/new.md');
    write(home, 'notes/by-hand.md', '# By hand\n\nThe owner wrote this.\n');
    commit(home, 'notes/by-hand.md');
    await refused('gbrain sync --source vault');
    await sync(home);
    write(home, 'notes/plain.md', '# Plain\n\nEdited by hand.\n');
    await refused('notes/plain.md');
    git(home, 'checkout', '-q', '--', 'notes/plain.md');
    rmSync(join(notes(home), 'notes/goes.md'));
    await refused('notes/goes.md');
    git(home, 'checkout', '-q', '--', 'notes/goes.md');
    git(home, 'checkout', '-q', '--detach');
    await refused('isn\'t on a branch');
    git(home, 'checkout', '-q', 'main');
    await put(home, 'notes/after', SECRET);
    await moves(home);
    expect(existsSync(join(home, '.gbrain', 'first-try-to-move.json'))).toBe(false);
    expect(await get(home, 'notes/meanwhile')).toContain('Saved by an agent.');
    await soon(home, () => git(home, 'ls-files').includes('notes/meanwhile.md'));
    expect(git(home, 'ls-files')).not.toContain('notes/after.md');
  }, 300_000);

  test('writes nothing into the repository from the old brain once it has moved', async () => {
    const home = await brain(), old = join(home, 'old');
    mkdirSync(old);
    cpSync(join(home, '.gitconfig'), join(old, '.gitconfig'));
    mkdirSync(join(old, '.gbrain'));
    cpSync(join(home, '.gbrain'), join(old, '.gbrain'), { recursive: true, filter: from => !/brain\.pglite|\/content(\/|$)/.test(from) });
    await moves(home);
    write(home, 'notes/by-hand.md', '# By hand\n\nThe owner wrote this.\n');
    commit(home, 'notes/by-hand.md');
    await get(home, 'notes/plain');
    const before = repository(home);
    for (const args of [['sync', '--source', 'vault'], ['sync', '--source', 'vault', '--full'], ['put', 'notes/late', '--force', '--source', 'vault'], ['delete', 'notes/plain', '--force', '--source', 'vault'], ['dream', '--source', 'vault'], ['sources', 'refresh', 'vault']]) {
      const it = await gbrain(old, args, '# Late\n');
      expect([args, it.code === 0 && args[0] !== 'dream', repository(home)]).toEqual([args, false, before]);
    }
    expect(existsSync(join(notes(home), 'notes/late.md'))).toBe(false);
  }, 300_000);

  test('keeps a page for certain readers in its file, for the owner alone on the Rust engine, and gives it back with its list', async () => {
    const home = await brain();
    const listed = (says: string) => `---\ntitle: For Bob\nreadable_by: ["member:bob"]\n---\n\n${says}\n`;
    for (const name of ['listed', 'listed-still', 'listed-by-hand']) write(home, `notes/${name}.md`, listed(`Only Bob reads ${name}.`));
    for (const name of ['one', 'still', 'by-hand']) write(home, `ruled/${name}.md`, `# Ruled ${name}\n\nThe folder says who reads this.\n`);
    commit(home, 'notes', 'ruled');
    git(home, 'push', '-q');
    await inOld(home, async e => {
      await e.executeRaw("INSERT INTO access_members (id) VALUES ('bob') ON CONFLICT DO NOTHING");
      await e.executeRaw("INSERT INTO access_policy_state (source_id) VALUES ('vault') ON CONFLICT DO NOTHING");
      await e.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('vault', 'r1', 'ruled/', ARRAY['member:bob'], 1)");
    });
    await sync(home);
    const limits = () => inOld(home, e => e.executeRaw<Row>("SELECT slug, compiled_truth AS text, frontmatter->'readable_by' AS list, page_readers AS readers, folder_rule_ids AS rules, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id = 'vault' AND (slug LIKE 'ruled/%' OR slug LIKE 'notes/listed%') ORDER BY slug"));
    const before = repository(home), was = await limits();
    expect(was.map(p => [p.slug, p.readers, p.rules])).toEqual([['notes/listed', ['member:bob'], null], ['notes/listed-by-hand', ['member:bob'], null], ['notes/listed-still', ['member:bob'], null], ['ruled/by-hand', null, ['vault:r1']], ['ruled/one', null, ['vault:r1']], ['ruled/still', null, ['vault:r1']]]);
    expect((await over(home)).code).toBe(1);
    const there = await over(home, '--limited-as-private');
    expect([there.code, there.err]).toEqual([0, expect.any(String)]);
    expect(repository(home)).toEqual(before);
    await put(home, 'notes/listed', listed('Now Bob reads more.'));
    await put(home, 'ruled/one', '# Ruled one\n\nNow it says more.\n');
    await put(home, 'ruled/new', '# Ruled new\n\nIt is new.\n');
    write(home, 'notes/listed-by-hand.md', listed('By hand, Bob reads more.'));
    write(home, 'ruled/by-hand.md', '# Ruled by-hand\n\nBy hand it says more.\n');
    commit(home, 'notes', 'ruled');
    await sync(home);
    for (const slug of ['notes/listed', 'notes/listed-by-hand', 'ruled/one', 'ruled/by-hand', 'ruled/new', 'ruled/still']) expect([slug, (await gbrain(home, ['get', slug, '--source', 'vault', '--as', 'bob'])).code]).toEqual([slug, 1]);
    const during = repository(home);
    const said = await back(home);
    expect([said.code, said.err]).toEqual([0, expect.any(String)]);
    const now = await limits();
    const text: Row = { 'notes/listed': 'Now Bob reads more.', 'notes/listed-by-hand': 'By hand, Bob reads more.', 'ruled/one': 'Now it says more.', 'ruled/by-hand': 'By hand it says more.' };
    expect(now).toEqual([...was.map((p): Row => ({ ...p, ...(text[p.slug] ? { text: expect.stringContaining(text[p.slug]) } : {}) })), { slug: 'ruled/new', text: expect.stringContaining('It is new.'), list: null, readers: null, rules: ['vault:r1'], visibility: 'private' }].sort((a, b) => (a.slug < b.slug ? -1 : 1)));
    expect(said.err).toContain('vault/ruled/new: this page is new in a folder with a rule, and is private too');
    // On the Rust engine nothing of theirs was committed but by the owner. What was changed there waits in its file for him, as after any save here.
    const { status, ...rest } = repository(home), { status: _s, ...then } = during;
    expect(rest).toEqual(then);
    expect(status).toBe(' M notes/listed-by-hand.md\n M notes/listed.md\n M ruled/by-hand.md\n M ruled/one.md\n?? ruled/new.md\n');
    expect(git(home, 'diff')).not.toContain('visibility: private');
    await sync(home);
    expect(await limits()).toEqual(now);
    expect(repository(home)).toEqual({ status, ...rest });
    commit(home, 'notes', 'ruled');
    await sync(home);
    expect(await limits()).toEqual(now);
  }, 300_000);

  test('goes on after it was killed, on the way over and back', async () => {
    const home = await brain(), before = repository(home), pages = await pagesOf(home);
    for (const after of [900, 1500, 2100, 2700]) {
      await gbrain(home, ['engine', 'move', '--to', join(home, 'rust'), '--leave-out', 'proposals'], '', after);
      expect(repository(home)).toEqual(before);
    }
    await moves(home);
    await put(home, 'notes/new', '# New\n\nA new one.\n');
    await put(home, 'notes/closes', '---\nvisibility: private\n---\n# Closes\n\nNow only one person reads this.\n');
    await soon(home, () => git(home, 'ls-files').includes('notes/new.md'));
    const there = repository(home);
    for (const after of [900, 1500, 2100, 2700]) {
      await gbrain(home, ['engine', 'back'], '', after);
      expect({ ...repository(home), status: '' }).toEqual({ ...there, status: '' });
    }
    const last = await back(home);
    // It may have been done before it was killed.
    expect([last.code === 0 || last.err.includes('wasn\'t moved'), last.err]).toEqual([true, expect.any(String)]);
    expect(repository(home)).toEqual({ ...there, status: ' M notes/closes.md\n?? notes/opens.md\n?? notes/secret.md\n' });
    expect((await pagesOf(home)).map(p => p.slug)).toEqual([...pages.map(p => p.slug), 'notes/new'].sort());
  }, 300_000);

  test('finishes the way back of a brain that pushes, when it was killed after everything was back', async () => {
    const home = await brain(), other = join(home, 'other'), folder = join(home, 'rust');
    const { admin_state: state } = JSON.parse(await done(home, ['sources', 'writer', 'status', 'vault', '--json'])) as { admin_state: string };
    await done(home, ['sources', 'writer', 'git-durability', 'vault', '--enable', '--admin-intent', 'writer_git_durability', '--expected-state', state]);
    const isPushed = (path: string) => git(home, 'ls-files').includes(path) && git(home, 'ls-remote', 'origin', 'main').split('\t')[0] === git(home, 'rev-parse', 'HEAD').trim();
    await put(home, 'notes/before', '# Before\n\nThe old brain pushed this.\n');
    await soon(home, () => isPushed('notes/before.md'));
    await moves(home);
    await put(home, 'notes/new', '# New\n\nA new one.\n');
    await soon(home, () => isPushed('notes/new.md'), 90);
    // The old brain doesn't take this name.
    await put(home, 'notes/nul', '# Nul\n\nIt stays there.\n');
    await done(home, ['transcripts', 'archive', 'off']);
    // Somebody has the same config.json in a second place.
    mkdirSync(join(other, '.gbrain'), { recursive: true });
    cpSync(join(home, '.gbrain', 'config.json'), join(other, '.gbrain', 'config.json'));
    await done(other, ['config', 'set', 'search.reranker.top_n_in', '7']);

    const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
    const killedOnce = async (is: () => boolean) => {
      const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'engine', 'back'], { env: { ...rest, HOME: home, GBRAIN_HOME: home, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1', GBRAIN_RUST_NEXT_BIN: PROGRAM }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
      while (p.exitCode === null && !is()) await Bun.sleep(1);
      p.kill('SIGKILL');
      await p.exited;
    };
    await killedOnce(() => existsSync(join(folder, 'moved-back.json')));
    const closed = () => inOld(home, async e => (await e.executeRaw("SELECT 1 FROM pg_proc WHERE proname = 'gbrain_closed'")).length);
    expect([configOf(home).engine, await closed()]).toEqual(['rust-next', 1]);
    // The remote doesn't answer for a while. That keeps nobody from the brain.
    const answers = join(home, 'answers'), slow = join(home, 'slow');
    writeFileSync(slow, `#!/bin/sh\nwhile [ ! -e '${answers}' ]; do sleep 0.1; done\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
    git(home, 'config', 'remote.origin.uploadpack', slow);
    // Killed once more, while it pushes.
    await killedOnce(() => configOf(home).engine !== 'rust-next');
    expect(configOf(home).engine).not.toBe('rust-next');
    const running = back(home);
    if (url) expect(await get(home, 'notes/new')).toContain('A new one.');
    expect(await Promise.race([running, Bun.sleep(500)])).toBeUndefined();
    // What somebody writes to config.json meanwhile stays.
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...configOf(home), written_meanwhile: true }));
    writeFileSync(answers, '');
    const again = await running;
    expect(configOf(home)).toMatchObject({ written_meanwhile: true });
    git(home, 'config', '--unset', 'remote.origin.uploadpack');
    expect([again.code, again.out + again.err]).toEqual([0, expect.stringContaining('notes/nul: ')]);
    expect(again.out).toContain('except for the 1 things named above');
    // The engine had no time to push this one.
    expect([again.out.includes('Not everything is on the remote'), isPushed('notes/nul.md')]).toEqual([false, true]);
    expect((JSON.parse((await gbrain(home, ['doctor', '--only', 'foreign_writers', '--json'])).out) as { checks: unknown[] }).checks).toEqual([expect.objectContaining({ name: 'foreign_writers', status: 'ok' })]);
    expect([configOf(home).engine, await closed()]).toEqual([url ? 'postgres' : 'pglite', 0]);
    expect(await get(home, 'notes/new')).toContain('A new one.');
    const isOn = async () => JSON.parse(await done(home, ['transcripts', 'archive', 'status', '--json'])).enabled as boolean;
    expect(await isOn()).toBe(false);
    await put(home, 'notes/after', '# After\n\nIt takes saves again.\n');

    await done(home, ['transcripts', 'archive', 'on']);
    const asItWas = join(other, 'config.json');
    cpSync(join(other, '.gbrain', 'config.json'), asItWas);
    // What its owner said over there stays on this machine, and nobody pushes for a brain that was given up.
    await soon(home, () => isPushed('notes/after.md'));
    write(home, 'notes/stays.md', '# Stays\n\nIt stays on this machine.\n');
    commit(home, 'notes/stays.md');
    const sources = join(folder, 'sources.json');
    writeFileSync(sources, JSON.stringify((JSON.parse(readFileSync(sources, 'utf8')) as Row[]).map(s => ({ ...s, push: 'never' }))));
    const off = await gbrain(other, ['transcripts', 'archive', 'off']);
    expect([off.code, off.out + off.err]).toEqual([1, expect.stringContaining('This brain isn\'t in use any more')]);
    const second = await back(other);
    expect([second.code, second.out + second.err]).toEqual([0, expect.stringContaining('gbrain config set search.reranker.top_n_in 7')]);
    expect([configOf(other).engine, await isOn()]).toEqual([configOf(home).engine, true]);
    cpSync(asItWas, join(other, '.gbrain', 'config.json'));
    const without = await back(other, '--discard');
    expect([without.code, without.out + without.err]).toEqual([0, expect.stringContaining('gbrain config set search.reranker.top_n_in 7')]);
    expect(without.out).toContain('had brought back before what was saved on the Rust engine');
    expect([configOf(other).engine, await isOn(), isPushed('notes/stays.md')]).toEqual([configOf(home).engine, true, false]);

    // Without that folder too, what was chosen since stays.
    renameSync(folder, join(home, 'gone'));
    cpSync(asItWas, join(other, '.gbrain', 'config.json'));
    const gone = await back(other, '--discard');
    expect([gone.code, gone.out + gone.err]).toEqual([0, expect.stringContaining('gbrain config set search.reranker.top_n_in 7')]);
    expect((await gbrain(home, ['config', 'get', 'search.reranker.top_n_in'])).out).not.toContain('7');

    // Moved again, it's the one that the older copy doesn't name. The new branch has no upstream.
    git(home, 'switch', '-qc', 'year-2027');
    await done(home, ['sync', '--source', 'vault', '--no-embed']);
    await done(home, ['engine', 'move', '--to', join(home, 'rust2'), '--leave-out', 'proposals']);
    await put(home, 'notes/second', '# Second\n\nSaved since the second move.\n');
    cpSync(asItWas, join(other, '.gbrain', 'config.json'));
    for (const more of [[], ['--discard']]) {
      const older = await back(other, ...more);
      expect([older.code, older.out + older.err]).toEqual([1, expect.stringContaining(`was moved to ${join(home, 'rust2')}`)]);
    }
    expect(await get(home, 'notes/second')).toContain('Saved since the second move.');
    const last = JSON.parse((await back(home, '--json')).out) as Row;
    expect([last.ok, last.not_pushed]).toEqual([true, [{ sources: ['vault'], why: 'no_upstream' }]]);
    expect((await back(home)).err).toContain('There is nothing to bring back');
  }, 300_000);

  test('takes along what is saved, committed, moved and left unfinished in the repository while it is copied', async () => {
    const home = await brain(), dir = join(home, 'rust');
    const round = (since: 'open' | 'again' | 'closed', during: (engine: BrainEngine) => Promise<void> = async () => undefined) => inOld(home, async engine => {
      const all = new BringOver(engine, PROGRAM, dir, ['proposals'], undefined, () => undefined) as unknown as { round: (since: string) => Promise<{ all: Copied }>; files: (since: string) => Promise<unknown> };
      const files = all.files.bind(all);
      // Somebody saves after the files were looked at and before the pages are read.
      all.files = async since => { const found = await files(since); await during(engine); return found; };
      expect(isSame((await all.round(since)).all)).toBe(true);
    });
    // As another process of this brain would, which this one can't start while it has the database open.
    const change = (engine: BrainEngine, sql: string) => engine.transaction(async tx => { await tx.executeRaw('SET LOCAL session_replication_role = replica'); await tx.executeRaw(sql); });
    await round('open', async engine => {
      await change(engine, "UPDATE pages SET frontmatter = frontmatter || '{\"visibility\": \"private\"}' WHERE slug = 'notes/closes'");
      await change(engine, "UPDATE pages SET deleted_at = now() WHERE slug = 'notes/goes'");
    });
    await inOld(home, e => change(e, "UPDATE pages SET deleted_at = NULL WHERE slug = 'notes/goes'"));

    write(home, 'notes/plain.md', '# Plain\n\nCommitted while it was copied. See [[people/alice-example]].\n');
    write(home, 'notes/by-hand.md', '# By hand\n\nIt was made while the rest was copied.\n');
    git(home, 'mv', 'notes/quoted.md', 'notes/moved.md');
    git(home, 'add', '-A', 'notes/by-hand.md', 'notes/plain.md');
    git(home, 'commit', '-qm', 'Meanwhile');
    await sync(home);
    await put(home, 'notes/saved', '# Saved\n\nThrough gbrain, while the rest was copied.\n');
    write(home, 'people/alice-example.md', 'Not finished.\n');
    await round('again', async () => { write(home, 'notes/later.md', '# Later\n\nNobody has read it.\n'); commit(home, 'notes/later.md'); });

    await expect(round('closed')).rejects.toThrow(/commits that this brain hasn't read/);
    git(home, 'stash', '-q', '--', 'people/alice-example.md');
    await sync(home);
    git(home, 'stash', 'pop', '-q');
    await expect(round('closed')).rejects.toThrow(/people\/alice-example\.md/);
    git(home, 'checkout', '--', 'people/alice-example.md');
    await put(home, 'notes/again', '# Again\n\nThe brain takes saves as before.\n');
    commit(home, 'notes/saved.md', 'notes/again.md');
    await sync(home);
    const before = repository(home), pages = await pagesOf(home);
    expect(pages.map(p => p.slug)).toEqual(['notes/again', 'notes/by-hand', 'notes/closes', 'notes/goes', 'notes/later', 'notes/moved', 'notes/opens', 'notes/plain', 'notes/reply', 'notes/saved', 'notes/secret', 'people/alice-example'].filter(s => pages.some(p => p.slug === s)));
    await moves(home);
    expect(repository(home)).toEqual(before);
    for (const { slug, text } of pages) expect(await get(home, slug)).toContain(String(text).trim().split('\n').at(-1)!);
    expect(await get(home, 'notes/closes')).toContain('visibility: private');
    await put(home, 'notes/after', '# After\n\nOn the Rust engine.\n');
    await soon(home, () => git(home, 'ls-files').includes('notes/after.md'));
    expect(git(home, 'ls-files')).not.toContain('secret');
    await returns(home);
    expect((await pagesOf(home)).map(p => p.slug)).toEqual([...pages.map(p => p.slug), 'notes/after'].sort());
  }, 300_000);

  test('what its owner committed and agents saved again since is no reason to ask for a sync', async () => {
    const home = await brain();
    for (const name of ['again', 'gone', 'left']) await put(home, `notes/${name}`, `# ${name}\n\nThe first text.\n`);
    const round = (since: 'open' | 'closed') => inOld(home, async engine => {
      const all = new BringOver(engine, PROGRAM, join(home, 'rust'), ['proposals'], undefined, () => undefined) as unknown as { round: (since: string) => Promise<{ all: Copied }> };
      expect(isSame((await all.round(since)).all)).toBe(true);
    });
    commit(home, 'notes/again.md', 'notes/gone.md', 'notes/left.md');
    await round('open');
    await put(home, 'notes/again', '# again\n\nThe second text.\n');
    await done(home, ['delete', 'notes/gone', '--force', '--source', 'vault']);
    await round('closed');
    write(home, 'notes/left.md', '# left\n\nBy hand.\n');
    commit(home, 'notes/left.md');
    await expect(round('closed')).rejects.toThrow(/commits that this brain hasn't read/);
    await sync(home);
    await moves(home);
    expect([await get(home, 'notes/again'), await get(home, 'notes/left')]).toEqual([expect.stringContaining('The second text.'), expect.stringContaining('By hand.')]);
    expect(git(home, 'show', 'HEAD:notes/again.md')).toContain('The second text.');
    expect(git(home, 'ls-files')).not.toContain('notes/gone.md');
  }, 300_000);

  test('a page that is deleted while its file is looked at doesn\'t end the move', async () => {
    const home = await brain();
    await inOld(home, async engine => {
      const all = new BringOver(engine, PROGRAM, join(home, 'rust'), ['proposals'], undefined, () => undefined) as unknown as { round: (since: string) => Promise<{ all: Copied }> };
      const ask = engine.executeRaw, deleted: string[] = [];
      // The pages are read by now, and their files aren't.
      engine.executeRaw = (async function (this: BrainEngine, sql: string, ...more: [unknown[]?]) {
        if (sql.includes('AS deletes') && !deleted.length) {
          deleted.push('notes/secret');
          await engine.transaction(async tx => { await tx.executeRaw('SET LOCAL session_replication_role = replica'); await tx.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug = 'notes/secret'"); });
        }
        return ask.call(this, sql, ...more);
      }) as typeof engine.executeRaw;
      expect(isSame((await all.round('open')).all)).toBe(true);
      expect(deleted).toEqual(['notes/secret']);
    });
  }, 300_000);

  test('sees in the last look at the repository what changed since the first', async () => {
    const home = await brain();
    await inOld(home, async engine => {
      const all = new BringOver(engine, PROGRAM, join(home, 'rust'), ['proposals'], undefined, () => undefined) as unknown as { round: (since: string) => Promise<{ all: Copied }> };
      const text = (of: string) => engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL session_replication_role = replica');
        await tx.executeRaw("UPDATE pages SET compiled_truth = replace(compiled_truth, $1, $2) WHERE slug = 'notes/plain'", of.split(' > '));
      });
      expect(isSame((await all.round('open')).all)).toBe(true);
      await text('See > Look at');
      await expect(all.round('closed')).rejects.toThrow(/notes\/plain/);
      await text('Look at > See');
      git(home, 'rm', '-q', '--cached', 'notes/plain.md');
      git(home, 'commit', '-qm', 'Not in Git any more');
      await expect(all.round('closed')).rejects.toThrow(/commits that this brain hasn't read/);
      git(home, 'reset', '-q', 'HEAD~1');
      write(home, 'people/alice-example.md', 'Not finished.\n');
      await expect(all.round('closed')).rejects.toThrow(/people\/alice-example\.md/);
      git(home, 'checkout', '--', 'people/alice-example.md');
      expect(isSame((await all.round('closed')).all)).toBe(true);
    });
  }, 300_000);
});
