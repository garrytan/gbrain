/**
 * #13778: a clone that is lost and made again is one commit deep, so sync could not see what had been deleted or renamed
 * upstream since its last run. It kept the deleted note, made a second page of the renamed one, wrote both files back into
 * the clone and said to push them.
 *
 * Real Git, no network: a wrapper sends the clone and fetch of the example address to a local bare repository. PGLite, and
 * PostgreSQL when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { runSources } from '../src/commands/sources.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const REMOTE = 'https://github.com/example/notes';
const realGit = Bun.which('git')!;
let engine: BrainEngine;
let work: string, seed: string, bare: string, clone: string;

const env = () => ({
  GBRAIN_HOME: join(work, 'home'), GBRAIN_SYNC_FAILURES_DIR: join(work, 'home'), PATH: `${join(work, 'bin')}:${process.env.PATH ?? ''}`,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
});
const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ['-C', cwd, '-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.invalid', ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
}).trim();
const note = (title: string) => `---\ntitle: ${title}\ntype: note\n---\n\nThe ${title} note is long enough to be found again after it is renamed.\n`;
const upstream = (message: string) => { git(seed, 'add', '-A'); git(seed, 'commit', '-qm', message); git(seed, 'push', '-q', '--force', bare, 'main'); };
const depth = () => git(clone, 'rev-list', '--count', 'HEAD');
const untracked = () => git(clone, 'status', '--short', '--untracked-files=all');

/** Runs `act` with what it prints. */
async function printed(act: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try { await withEnv(env(), act); } finally { console.log = log; console.error = error; }
  return lines.join('\n');
}
const sync = (opts: Record<string, unknown> = {}) => printed(() => performSync(engine, { sourceId: 'notes', noEmbed: true, noExtract: true, concurrency: 1, ...opts } as never));
const pages = async () => (await engine.executeRaw<{ id: number; slug: string }>(
  "SELECT id, slug FROM pages WHERE source_id = 'notes' AND deleted_at IS NULL ORDER BY slug", []));
const slugs = async () => (await pages()).map(page => page.slug);
const loseClone = () => rmSync(clone, { recursive: true, force: true });
/** From here on the clone is one the user makes, as a container does at every start, and gbrain writes pages into it. */
async function cloneByHand(...how: string[]): Promise<void> {
  loseClone();
  clone = join(work, 'my-notes');
  git(work, 'clone', '-q', ...how, `file://${bare}`, clone);
  await engine.executeRaw("UPDATE sources SET config = config - ARRAY['remote_url', 'url_clone', 'managed_clone'], local_path = $1 WHERE id = 'notes'", [clone]);
}
/** One note is deleted and one renamed upstream, not in the second it was imported: Git keeps whole seconds. */
function deleteAndRename(): void { Bun.sleepSync(1100); git(seed, 'rm', '-q', 'gone.md'); git(seed, 'mv', 'old.md', 'new.md'); upstream('delete and rename'); }

for (const backend of testBackends()) describe(`a lost clone (${backend})`, () => {
  let close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (backend === 'postgres') return void ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    const pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    [engine, close] = [pglite, () => pglite.disconnect()];
  }, 120_000);
  afterAll(async () => { await close?.(); if (work) rmSync(work, { recursive: true, force: true }); });

  beforeEach(async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1', []);
    await engine.executeRaw("DELETE FROM pages WHERE source_id = 'notes'", []);
    await engine.executeRaw("DELETE FROM sources WHERE id = 'notes'", []);
    if (work) rmSync(work, { recursive: true, force: true });
    work = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-lost-clone-')));
    const bin = join(work, 'bin');
    [seed, bare] = [join(work, 'seed'), join(work, 'remote.git')];
    for (const dir of [seed, bin, join(work, 'home')]) mkdirSync(dir);
    git(seed, 'init', '-q', '-b', 'main');
    for (const name of ['keep', 'more', 'gone', 'old']) writeFileSync(join(seed, `${name}.md`), note(name));
    git(work, 'init', '-q', '--bare', '-b', 'main', bare);
    upstream('first notes');
    writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in *' --unshallow '*) [ ! -e '${work}/no-history' ] || { echo 'fatal: the remote hung up' >&2; exit 128; };; esac
for arg in "$@"; do
  case "$arg" in clone|fetch|pull|ls-remote) export GIT_ALLOW_PROTOCOL=file; exec '${realGit}' -c 'url.file://${bare}.insteadOf=${REMOTE}' "$@";; esac
done
exec '${realGit}' "$@"
`);
    chmodSync(join(bin, 'git'), 0o755);
    clone = (await withEnv(env(), () => addSource(engine, { id: 'notes', remoteUrl: REMOTE }))).local_path!;
    await sync();
    expect(await slugs()).toEqual(['gone', 'keep', 'more', 'old']);
    expect(depth()).toBe('1');
  }, 60_000);

  const asUsual = async (before: Array<{ id: number; slug: string }>, said: string) => {
    expect(await slugs()).toEqual(['keep', 'more', 'new']);
    expect((await pages()).find(page => page.slug === 'new')!.id).toBe(before.find(page => page.slug === 'old')!.id);
    expect(untracked()).toBe('');
    expect(said).not.toContain('never committed');
    expect(said).not.toContain('Commit + push');
  };

  test('sync makes the clone again: the deleted note goes and the renamed one keeps its page', async () => {
    const before = await pages();
    deleteAndRename();
    loseClone();
    await asUsual(before, await sync());
  }, 60_000);

  test('sources restore makes the clone again, and the next sync runs without pulling', async () => {
    const before = await pages();
    await printed(() => runSources(engine, ['archive', 'notes']));
    deleteAndRename();
    loseClone();
    await printed(() => runSources(engine, ['restore', 'notes']));
    expect(existsSync(join(clone, '.git'))).toBe(true);
    await asUsual(before, await sync({ noPull: true }));
  }, 60_000);

  test('the user made the clone again, one commit deep', async () => {
    const before = await pages();
    deleteAndRename();
    await cloneByHand('--depth=1');
    await asUsual(before, await sync());
  }, 60_000);

  test('the user made the clone again, one commit deep, and runs a full sync', async () => {
    const before = await pages();
    deleteAndRename();
    await cloneByHand('--depth=1');
    await asUsual(before, await sync({ full: true }));
  }, 60_000);

  test('nothing new upstream: no history is fetched', async () => {
    loseClone();
    await sync();
    expect(depth()).toBe('1');
    expect(await slugs()).toEqual(['gone', 'keep', 'more', 'old']);
  }, 60_000);

  test('the history cannot be fetched: both pages stay, no file is written, and sync says what it does not know', async () => {
    deleteAndRename();
    await cloneByHand('--depth=1');
    writeFileSync(join(work, 'no-history'), '');
    for (const opts of [{}, { full: true }]) {
      const said = await sync(opts);
      expect(await slugs()).toEqual(['gone', 'keep', 'more', 'new', 'old']);
      expect(untracked()).toBe('');
      expect(said).toContain("Could not fetch the full history of source \"notes\"");
      expect(said).toContain("Kept 2 page(s) of source 'notes' whose file is gone: gone, old.");
      expect(said).toContain('No file was written for these pages.');
      expect(said).not.toContain('Commit + push');
    }
    rmSync(join(work, 'no-history'));
    // The new file got a page of its own meanwhile, so the old page is the only one with what was saved on it.
    const said = await sync({ full: true });
    expect(await slugs()).toEqual(['keep', 'more', 'new', 'old']);
    expect(said).toContain("Kept 1 page(s) of source 'notes' whose file is gone: old.");
    expect(said).toContain('The file was renamed upstream while this clone lacked the history');
    expect(untracked()).toBe('');

    // Also once the new file has nothing left of the old text.
    writeFileSync(join(seed, 'new.md'), note('entirely different').replaceAll('note', 'thing'));
    upstream('rewrite');
    await sync();
    await sync({ full: true });
    expect(await slugs()).toEqual(['keep', 'more', 'new', 'old']);
  }, 120_000);

  test('upstream rewrote the synced commit: the pages stay unknown, also for a full sync later', async () => {
    git(seed, 'rm', '-q', 'gone.md');
    git(seed, 'mv', 'old.md', 'new.md');
    git(seed, 'commit', '-q', '--amend', '-m', 'rewritten');
    git(seed, 'push', '-q', '--force', bare, 'main');
    git(bare, 'reflog', 'expire', '--expire=now', '--all');
    git(bare, 'gc', '-q', '--prune=now');
    await cloneByHand();
    for (const opts of [{}, { full: true }, { full: true }]) {
      const said = await sync(opts);
      expect(await slugs()).toEqual(['gone', 'keep', 'more', 'new', 'old']);
      expect(untracked()).toBe('');
      expect(said).toContain('is no longer in the repository. No file was written for these pages.');
      expect(said).not.toContain('Commit + push');
    }
    // A page written after that, whose file was never committed, is still written back (#2426).
    await Bun.sleep(5);
    await engine.putPage('memories/later', { type: 'note', title: 'Later', compiled_truth: 'Only the brain has this.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });
    await engine.executeRaw("UPDATE pages SET source_path = 'memories/later.md' WHERE source_id = 'notes' AND slug = 'memories/later'", []);
    expect(await sync({ full: true })).toContain('Kept 1 page(s) whose markdown was never committed to git');
    expect(untracked()).toBe('?? memories/later.md');
  }, 90_000);

  test('a page that was never committed stays and gets its file back, after the history was fetched for it', async () => {
    await engine.putPage('memories/mine', { type: 'note', title: 'Mine', compiled_truth: 'Only the brain has this.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });
    await engine.executeRaw("UPDATE pages SET source_path = 'memories/mine.md' WHERE source_id = 'notes' AND slug = 'memories/mine'", []);
    deleteAndRename();
    await cloneByHand('--depth=1');
    await sync();
    expect(await slugs()).toEqual(['keep', 'memories/mine', 'more', 'new']);
    await sync({ full: true });
    expect(await slugs()).toEqual(['keep', 'memories/mine', 'more', 'new']);
    expect(untracked()).toBe('?? memories/mine.md');
  }, 90_000);

  const brainOnly = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Only the brain has this.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });

  test('a file of that name was deleted long before the note was made: the note stays', async () => {
    writeFileSync(join(seed, 'memo.md'), note('an old memo')); upstream('memo');
    git(seed, 'rm', '-q', 'memo.md'); upstream('no memo');
    await cloneByHand('--depth=1');
    await sync();
    await Bun.sleep(1100); // Git keeps whole seconds
    writeFileSync(join(clone, 'memo.md'), note('another memo'));
    await sync({ full: true });
    expect(await slugs()).toContain('memo');
    await cloneByHand('--depth=1');
    const said = await sync({ full: true });
    expect(await slugs()).toEqual(['gone', 'keep', 'memo', 'more', 'old']);
    expect(said).toContain('never with the text of the page');
    expect(untracked()).toBe('');
  }, 90_000);

  test('a note that a merge commit itself added is known as committed', async () => {
    git(seed, 'checkout', '-qb', 'topic'); writeFileSync(join(seed, 'topic.md'), note('topic')); git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'topic');
    git(seed, 'checkout', '-q', 'main'); writeFileSync(join(seed, 'main.md'), note('main')); git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'main');
    git(seed, 'merge', '-q', '--no-ff', '--no-commit', 'topic'); writeFileSync(join(seed, 'merged.md'), note('merged')); upstream('merge');
    await cloneByHand('--depth=1');
    await sync();
    await brainOnly('mine');
    await engine.executeRaw("UPDATE pages SET source_path = 'mine.md' WHERE source_id = 'notes' AND slug = 'mine'", []);
    git(seed, 'rm', '-q', 'merged.md'); upstream('no merged');
    await sync({ full: true });
    expect(await slugs()).toEqual(['gone', 'keep', 'main', 'mine', 'more', 'old', 'topic']);
    expect(untracked()).toBe('?? mine.md');
  }, 90_000);

  test('an excluded file whose name leads to the slug of a page that is not its own', async () => {
    writeFileSync(join(seed, 'diary-.md'), note('not for the brain')); upstream('diary');
    const opts = { exclude: ['diary-.md'] };
    await sync(opts);
    await brainOnly('diary');
    git(seed, 'rm', '-q', 'diary-.md'); upstream('no diary');
    loseClone();
    await sync(opts);
    expect(await slugs()).toContain('diary');
  }, 90_000);

  test('a file excluded in one run and not in the next leads to the slug of a page that is not its own', async () => {
    writeFileSync(join(seed, 'diary-.md'), note('not for the brain')); upstream('diary');
    await sync({ exclude: ['diary-.md'] });
    await brainOnly('diary');
    git(seed, 'rm', '-q', 'diary-.md'); upstream('no diary');
    loseClone();
    expect(await sync()).toContain('the page records no file and has another text');
    expect(await slugs()).toContain('diary');
  }, 90_000);

  test.each([{ exclude: ['diary-.md'] }, {}])('a file whose name leads to the slug of a page that is not its own is renamed (%j)', async opts => {
    writeFileSync(join(seed, 'diary-.md'), note('not for the brain')); upstream('diary');
    await sync({ exclude: ['diary-.md'] });
    await brainOnly('diary');
    const before = (await pages()).find(page => page.slug === 'diary')!;
    git(seed, 'mv', 'diary-.md', 'new.md'); upstream('rename diary');
    loseClone();
    expect(await sync(opts)).toContain('the page records no file and has another text');
    expect(await slugs()).toEqual(['diary', 'gone', 'keep', 'more', 'new', 'old']);
    expect((await pages()).find(page => page.slug === 'diary')!.id).toBe(before.id);
    expect((await engine.getPage('diary', { sourceId: 'notes' }))!.compiled_truth).toContain('Only the brain has this.');
    expect((await engine.getPage('new', { sourceId: 'notes' }))!.compiled_truth).toContain('The not for the brain note');
    await sync(opts);
    expect(await slugs()).toContain('diary');
  }, 90_000);

  test('two files whose names lead to the same page are renamed together: the page follows its own file', async () => {
    const code = (name: string) => `export function ${name}(): string {\n  return 'the ${name} file';\n}\n`;
    writeFileSync(join(seed, 'diary.md'), note('diary')); writeFileSync(join(seed, 'foo.ts'), code('foo')); upstream('own files');
    await sync({ strategy: 'auto' });
    await engine.executeRaw("UPDATE pages SET source_path = NULL WHERE source_id = 'notes'", []);
    writeFileSync(join(seed, 'diary-.md'), note('another')); writeFileSync(join(seed, 'foo-.ts'), code('another')); upstream('other files');
    const exclude = ['diary-.md', 'foo-.ts'];
    await sync({ strategy: 'auto', exclude });
    const before = await pages();
    for (const [from, to] of [['diary-.md', 'junk.md'], ['diary.md', 'moved.md'], ['foo-.ts', 'junk.ts'], ['foo.ts', 'moved.ts']]) git(seed, 'mv', from, to);
    upstream('rename all four');
    loseClone();
    await sync({ strategy: 'auto', exclude });
    const after = await pages();
    const id = (list: typeof before, slug: string) => list.find(page => page.slug === slug)?.id;
    expect([id(after, 'moved'), id(after, 'moved-ts')]).toEqual([id(before, 'diary'), id(before, 'foo-ts')]);
    for (const slug of ['junk', 'junk-ts']) expect((await engine.getPage(slug, { sourceId: 'notes' }))!.compiled_truth).toContain('another');
  }, 90_000);

  test('a page of that name in another source says nothing about the page of the default source', async () => {
    await engine.executeRaw("DELETE FROM pages WHERE source_id = 'default'", []);
    const repoPath = join(work, 'default-notes');
    git(work, 'clone', '-q', bare, repoPath);
    const opts = { sourceId: undefined, repoPath, noPull: true };
    for (const name of ['diary-', 'draft-']) writeFileSync(join(repoPath, `${name}.md`), note(name));
    git(repoPath, 'add', '-A'); git(repoPath, 'commit', '-qm', 'left out');
    await sync({ ...opts, exclude: ['diary-.md', 'draft-.md'] });
    for (const slug of ['diary', 'draft']) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Only the brain has this.', timeline: '', frontmatter: {} });
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Of the other source.', timeline: '', frontmatter: {}, source_path: `${slug}-.md` }, { sourceId: 'notes' });
    }
    git(repoPath, 'rm', '-q', 'diary-.md'); writeFileSync(join(repoPath, 'draft-.md'), note('edited')); git(repoPath, 'commit', '-qam', 'delete and edit');
    const said = await sync({ ...opts, exclude: ['draft-.md'] });
    expect(said).toContain('has another text');
    for (const slug of ['diary', 'draft']) expect((await engine.getPage(slug))!.compiled_truth).toContain('Only the brain has this.');
  }, 90_000);

  test('an excluded file whose name leads to the slug of a page that is not its own is edited', async () => {
    writeFileSync(join(seed, 'diary-.md'), note('not for the brain')); upstream('diary');
    const opts = { exclude: ['diary-.md'] };
    await sync(opts);
    await brainOnly('diary');
    writeFileSync(join(seed, 'diary-.md'), note('still not for the brain')); upstream('edit diary');
    loseClone();
    await sync(opts);
    expect(await slugs()).toContain('diary');
  }, 90_000);

  test('pages from before gbrain recorded files follow a rename and a deletion, also code', async () => {
    for (const name of ['moved', 'removed']) writeFileSync(join(seed, `${name}.ts`), `export function ${name}(): string {\n  return 'the ${name} file';\n}\n`);
    upstream('code');
    await sync({ strategy: 'auto' });
    await engine.executeRaw("UPDATE pages SET source_path = NULL WHERE source_id = 'notes'", []);
    const before = await pages();
    git(seed, 'rm', '-q', 'removed.ts'); git(seed, 'mv', 'moved.ts', 'kept.ts'); git(seed, 'mv', 'old.md', 'new.md'); upstream('rename and delete');
    loseClone();
    await sync({ strategy: 'auto' });
    expect(await slugs()).toEqual(['gone', 'keep', 'kept-ts', 'more', 'new']);
    const id = (list: typeof before, slug: string) => list.find(page => page.slug === slug)!.id;
    const after = await pages();
    expect([id(after, 'kept-ts'), id(after, 'new')]).toEqual([id(before, 'moved-ts'), id(before, 'old')]);
  }, 90_000);

  test('which file a page records can\'t be read: the page of another note stays', async () => {
    writeFileSync(join(seed, 'diary-.md'), note('not for the brain')); upstream('diary');
    await sync({ exclude: ['diary-.md'] });
    await brainOnly('diary');
    git(seed, 'rm', '-q', 'diary-.md'); upstream('no diary');
    const read = engine.executeRaw;
    let failed = 0;
    engine.executeRaw = function (this: BrainEngine, ...args: Parameters<typeof read>) {
      if (args[0].startsWith('SELECT slug, source_path FROM pages WHERE slug IN') && !failed++) return Promise.reject(new Error('canceling statement due to statement timeout'));
      return read.apply(this, args);
    } as typeof read;
    try { await sync(); } finally { engine.executeRaw = read; }
    expect(failed).toBeGreaterThan(0);
    expect(await slugs()).toContain('diary');
  }, 90_000);

  test('a page from before gbrain recorded files goes with its file, unless it was changed in the brain', async () => {
    await engine.executeRaw("UPDATE pages SET source_path = NULL WHERE source_id = 'notes'", []);
    await engine.putPage('old', { type: 'note', title: 'old', compiled_truth: 'Changed in the brain only.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });
    git(seed, 'rm', '-q', 'gone.md', 'old.md'); upstream('delete both');
    const said = await sync();
    expect(await slugs()).toEqual(['keep', 'more', 'old']);
    expect(said).toContain("Kept 1 page(s) of source 'notes' whose file is gone: old.");
  }, 90_000);

  test('another file of that name came and went upstream after the last sync: the note only the brain has stays', async () => {
    await cloneByHand('--depth=1');
    writeFileSync(join(clone, 'memo.md'), note('my memo'));
    await sync({ full: true });
    expect(await slugs()).toContain('memo');
    await Bun.sleep(1100); // Git keeps whole seconds
    writeFileSync(join(seed, 'memo.md'), note('another memo')); upstream('memo');
    git(seed, 'rm', '-q', 'memo.md'); upstream('no memo');
    await cloneByHand('--depth=1');
    const said = await sync({ full: true });
    expect(await slugs()).toEqual(['gone', 'keep', 'memo', 'more', 'old']);
    expect(said).toContain('never with the text of the page');
    expect(untracked()).toBe('');
  }, 90_000);

  test('two clones were lost, the first with history upstream no longer has: finding the second again settles nothing', async () => {
    const backup = join(work, 'backup.git'), first = git(seed, 'rev-parse', 'HEAD');
    git(work, 'clone', '-q', '--bare', bare, backup);
    git(seed, 'checkout', '-q', '--orphan', 'again'); git(seed, 'rm', '-qf', 'gone.md'); git(seed, 'commit', '-qm', 'unrelated history'); git(seed, 'branch', '-qM', 'main'); git(seed, 'push', '-q', '--force', bare, 'main');
    git(bare, 'reflog', 'expire', '--expire=now', '--all'); git(bare, 'gc', '-q', '--prune=now');
    await cloneByHand('--depth=1');
    await sync();
    expect(await slugs()).toContain('gone');
    writeFileSync(join(seed, 'later.md'), note('later')); upstream('later');
    await cloneByHand('--depth=1');
    await sync({ noPull: true });
    const said = await sync({ full: true });
    expect(await slugs()).toEqual(['gone', 'keep', 'later', 'more', 'old']);
    expect(untracked()).toBe('');
    expect(said).not.toContain('Commit + push');
    // The first is found again too, without a branch that leads to it.
    git(clone, 'fetch', '-q', `file://${backup}`, first);
    await sync({ full: true });
    expect(await slugs()).toEqual(['keep', 'later', 'more', 'old']);
    expect(untracked()).toBe('');
  }, 90_000);

  test('the synced commit is there again after a run without it: a page that was never committed gets its file back', async () => {
    await brainOnly('mine');
    await engine.executeRaw("UPDATE pages SET source_path = 'mine.md' WHERE source_id = 'notes' AND slug = 'mine'", []);
    deleteAndRename();
    await cloneByHand('--depth=1');
    expect(await sync({ noPull: true })).toContain('gone, mine, old');
    await sync({ full: true });
    expect(await slugs()).toEqual(['keep', 'mine', 'more', 'new', 'old']);
    expect(untracked()).toBe('?? mine.md');
  }, 90_000);

  test('a file of the same name on a branch this checkout never had: the note that only the brain has stays', async () => {
    writeFileSync(join(seed, 'second.md'), note('second')); upstream('second');
    await cloneByHand('--depth=1');
    git(clone, 'checkout', '-q', '--detach', 'HEAD');
    await sync();
    await brainOnly('launch');
    await engine.executeRaw("UPDATE pages SET source_path = 'launch.md' WHERE source_id = 'notes' AND slug = 'launch'", []);
    writeFileSync(join(seed, 'launch.md'), note('another launch')); upstream('launch');
    git(clone, 'fetch', '-q', 'origin', '+main:refs/remotes/origin/main');
    expect(await sync({ full: true })).toContain('never with the text of the page');
    expect(await slugs()).toContain('launch');
    expect(untracked()).toBe('');
  }, 90_000);

  test('upstream took a note out of its last commit and the user reset the clone to that: the note stays in the brain and no file is written', async () => {
    await cloneByHand();
    await sync();
    git(seed, 'rm', '-q', 'gone.md'); git(seed, 'commit', '-q', '--amend', '-m', 'rewritten');
    git(seed, 'push', '-q', '--force', bare, 'main');
    git(clone, 'fetch', '-q'); git(clone, 'reset', '-q', '--hard', 'origin/main');
    const said = await sync({ full: true });
    expect(await slugs()).toEqual(['gone', 'keep', 'more', 'old']);
    expect(untracked()).toBe('');
    expect(said).toContain('Kept 1 page(s)');
    expect(said).not.toContain('Commit + push');
  }, 90_000);

  test('upstream rewrote the synced commit while a rename was held: the renamed page is not written back later', async () => {
    await cloneByHand();
    await sync();
    await Bun.sleep(20);
    writeFileSync(join(seed, 'secret.md'), note('secret')); upstream('secret');
    await sync();
    git(seed, 'mv', 'secret.md', 'secret-bad.md'); writeFileSync(join(seed, 'secret-bad.md'), note('secret').replace('type: note', 'type: note\nslug: keep')); upstream('a rename onto a taken slug');
    await sync();
    expect(await slugs()).toContain('secret');
    git(seed, 'checkout', '-q', '--orphan', 'again'); git(seed, 'commit', '-qm', 'rewritten'); git(seed, 'branch', '-qM', 'main'); git(seed, 'push', '-q', '--force', bare, 'main');
    git(bare, 'reflog', 'expire', '--expire=now', '--all'); git(bare, 'gc', '-q', '--prune=now');
    await cloneByHand();
    await sync();
    git(seed, 'rm', '-q', 'secret-bad.md'); upstream('no secret');
    const said = [await sync({ full: true }), await sync({ full: true })].join('\n');
    expect(untracked()).toBe('');
    expect(said).not.toContain('Commit + push');
  }, 90_000);
});
