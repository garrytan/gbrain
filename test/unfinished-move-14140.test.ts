/**
 * #14140: a fast-forward that stopped part-way (a full disk, a failed Git LFS download, a killed process) left incoming
 * files written, one of them cut short, under the old HEAD. To Git they were local edits: every later pull was refused,
 * and a commit in between published the cut-off notes. Seams: none; real repositories, a real write limit, a real
 * required filter and a real kill. The managed half runs on PGLite, and on Postgres with GBRAIN_TEST_ALLOW_DATABASE_URL=1.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { commitAndPush, pullShared } from '../src/core/git/commit-push.ts';
import { pullRepo } from '../src/core/git-remote.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { refreshWorktree } from '../src/core/persistence/worktree-refresh.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { page, withRefreshFixture } from './helpers/worktree-refresh-fixture.ts';

const MODULES = join(import.meta.dir, '..', 'src', 'core');
const LONG = 'A line about the garden.\n'.repeat(8_000);
const files = { 'a.md': 'Old text.\n', 'gone.md': 'Goes away.\n', 'log.md': LONG, 'other.md': 'Untouched upstream.\n', 'z.bin': 'v1\n', '.gitattributes': '*.bin filter=store\n' };
const incoming = { 'a.md': 'New text.\n', 'gone.md': null, 'log.md': `Today.\n${LONG}`, 'new/today.md': `A new note.\n${LONG}`, 'other.md': 'Untouched upstream.\n', 'z.bin': 'v2\n' };

let dir: string, reader: string, writer: string, tip: string;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
const at = (path: string) => join(reader, path);
const read = (path: string) => existsSync(at(path)) ? readFileSync(at(path), 'utf8') : null;
const put = (root: string, path: string, text: string | null) => {
  if (text === null) { rmSync(join(root, path)); return; }
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const contents = (of: Record<string, string | null>) => Object.fromEntries(Object.keys(of).map(path => [path, read(path)]));
const status = () => git(reader, 'status', '--porcelain');
const head = () => git(reader, 'rev-parse', 'HEAD');
const allowed = <T>(run: () => T) => withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, run);
const sync = () => allowed(() => pullRepo(reader)).then(() => 'pulled', (error: Error) => error.message);
const store = (smudge: string) => { git(reader, 'config', 'filter.store.clean', 'cat'); git(reader, 'config', 'filter.store.required', 'true'); git(reader, 'config', 'filter.store.smudge', smudge); };

/** Git on a disk with room for files of at most 100 KiB, for the Git commands named here. */
const fullDiskFor = (...commands: string[]) => writeFileSync(join(dir, 'full'), commands.join(' '));

/** One of gbrain's ways to bring remote commits in, in a process of its own. */
function pullInChild(how: 'sync' | 'shared') {
  const script = how === 'sync'
    ? `const { pullRepo } = await import(${JSON.stringify(join(MODULES, 'git-remote.ts'))}); await pullRepo(${JSON.stringify(reader)});`
    : `const { pullShared } = await import(${JSON.stringify(join(MODULES, 'git/commit-push.ts'))}); pullShared(${JSON.stringify(reader)});`;
  writeFileSync(join(dir, 'pull.ts'), script);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', 'git'), `#!/bin/bash
for command in $(cat ${JSON.stringify(join(dir, 'full'))} 2>/dev/null); do
  case " $* " in *" $command "*) trap '' XFSZ; ulimit -f 100;; esac
done
exec ${JSON.stringify(Bun.which('git')!)} "$@"
`, { mode: 0o755 });
  return spawnSync(process.execPath, [join(dir, 'pull.ts')], { encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined } });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-unfinished-'));
  const remote = join(dir, 'remote.git');
  reader = join(dir, 'reader'); writer = join(dir, 'writer');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, writer], { stdio: 'ignore' });
  git(writer, 'checkout', '-q', '-b', 'main');
  for (const [path, text] of Object.entries(files)) put(writer, path, text);
  git(writer, 'add', '-A'); git(writer, 'commit', '-qm', 'one'); git(writer, 'push', '-q', '-u', 'origin', 'main');
  execFileSync('git', ['clone', '-q', remote, reader], { stdio: 'ignore' });
  for (const [path, text] of Object.entries(incoming)) put(writer, path, text);
  git(writer, 'add', '-A'); git(writer, 'commit', '-qm', 'two'); git(writer, 'push', '-q', 'origin', 'main');
  tip = git(writer, 'rev-parse', 'HEAD');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** Everything as the remote has it, and nothing left that Git calls a local edit. */
const expectWhole = () => {
  expect(head()).toBe(tip);
  expect(contents(incoming)).toEqual(incoming);
  expect(status()).toBe('');
};

describe('an update that stopped part-way', () => {
  for (const how of ['sync', 'shared'] as const) {
    test(`full disk, ${how}: the checkout is as it was, and the next pull brings everything`, async () => {
      const before = head();
      fullDiskFor('merge');
      const full = pullInChild(how);
      expect(full.status).not.toBe(0);
      expect(`${full.stdout}${full.stderr}`).toContain('put back');
      expect(head()).toBe(before);
      expect(contents({ ...files, 'new/today.md': null })).toEqual({ ...files, 'new/today.md': null });
      expect(status()).toBe('');
      fullDiskFor();
      expect(pullInChild(how).status).toBe(0);
      expectWhole();
    }, 60_000);

    test(`a disk that stays full, ${how}: gbrain says what is incomplete, and the next pull with room brings everything`, async () => {
      fullDiskFor('merge', 'checkout-index');
      for (let attempt = 0; attempt < 2; attempt++) {
        const full = pullInChild(how);
        expect(full.status).not.toBe(0);
        expect(`${full.stdout}${full.stderr}`).toContain('log.md');
        expect(`${full.stdout}${full.stderr}`).toContain('the whole text is in Git');
      }
      fullDiskFor();
      expect(pullInChild(how).status).toBe(0);
      expectWhole();
    }, 60_000);

    test(`a download that fails, ${how}: nothing stays behind, and the next pull brings everything`, async () => {
      store('grep -v v2');
      expect(pullInChild(how).status).not.toBe(0);
      expect(contents({ ...files, 'new/today.md': null })).toEqual({ ...files, 'new/today.md': null });
      store('cat');
      expect(pullInChild(how).status).toBe(0);
      expectWhole();
    }, 60_000);
  }

  test('a killed gbrain: a commit in between publishes none of the cut-off text, and the next pull brings everything', async () => {
    const before = head();
    store(`kill -9 $(ps -o ppid= -p $PPID) $PPID; cat`);
    expect(pullInChild('sync').signal).toBe('SIGKILL');
    rmSync(join(reader, '.git', 'index.lock'), { force: true });
    store('cat');
    expect(read('a.md')).toBe('New text.\n');
    truncateSync(at('new/today.md'), 5_000);
    truncateSync(at('log.md'), 5_000);
    put(reader, 'mine.md', 'My own note.\n');
    git(reader, 'config', 'user.name', 'Example'); git(reader, 'config', 'user.email', 'example@example.invalid');
    const commit = (...paths: string[]) => allowed(() => commitAndPush({ repo: reader, cwd: reader, paths, message: 'my note' }));
    await expect(commit('new/today.md')).rejects.toThrow();
    await commit('mine.md', 'log.md');
    expect(git(reader, 'log', '--format=%s', '--no-merges', `${before}..HEAD`, '--not', tip)).toBe('my note');
    expect(git(reader, 'show', '--name-only', '--format=', git(reader, 'log', '--format=%H', '--grep=my note'))).toBe('mine.md');
    expect(await sync()).toBe('pulled');
    expect(contents(incoming)).toEqual(incoming);
    expect(read('mine.md')).toBe('My own note.\n');
    expect(status()).toBe('');
  }, 60_000);

  test('a file the person had changed before the update stays theirs', async () => {
    store('false');
    put(reader, 'gone.md', 'My own wording.\n');
    expect(await sync()).not.toBe('pulled');
    expect(read('gone.md')).toBe('My own wording.\n');
    store('cat');
    expect(await sync()).not.toBe('pulled');
    expect(read('gone.md')).toBe('My own wording.\n');
  }, 60_000);
});

/** What an older gbrain or a plain `git pull` left: incoming files written under the old HEAD, and no note about it. */
function leaveHalfDone(): void {
  git(reader, 'fetch', '-q', 'origin');
  put(reader, 'a.md', incoming['a.md']); put(reader, 'gone.md', null);
  put(reader, 'log.md', incoming['log.md'].slice(0, 5_000));
  put(reader, 'new/today.md', incoming['new/today.md'].slice(0, 5_000));
}

describe('a checkout an older version left half-updated', () => {
  test('gbrain sync gets past it', async () => {
    leaveHalfDone();
    expect(await sync()).toBe('pulled');
    expectWhole();
  }, 60_000);

  test('the scheduled pull does not take it for an edit in progress', async () => {
    leaveHalfDone();
    expect((await allowed(() => pullShared(reader, { requireClean: true }))).status).toBe('advanced');
    expectWhole();
  }, 60_000);

  test('with an edit in progress the scheduled pull still waits and touches nothing', async () => {
    leaveHalfDone();
    put(reader, 'other.md', 'In progress.\n');
    const before = contents(incoming);
    expect((await allowed(() => pullShared(reader, { requireClean: true }))).status).toBe('skipped_dirty');
    expect(contents(incoming)).toEqual(before);
  }, 60_000);

  test('an incoming note the person edited stops the pull, and no file is touched', async () => {
    leaveHalfDone();
    put(reader, 'log.md', `${LONG}My own line.\n`);
    const before = contents(incoming);
    expect(await sync()).not.toBe('pulled');
    expect(contents(incoming)).toEqual(before);
  }, 60_000);

  test('a note the person shortened is theirs', async () => {
    git(writer, 'rm', '-q', '--cached', 'log.md');
    put(writer, 'log.md', `${LONG}One more line.\n`);
    git(writer, 'add', 'log.md'); git(writer, 'commit', '-qm', 'three'); git(writer, 'push', '-q', 'origin', 'main');
    const shorter = LONG.slice(0, 5_000);
    put(reader, 'log.md', shorter);
    expect(await sync()).not.toBe('pulled');
    expect(read('log.md')).toBe(shorter);
  }, 60_000);
});

describe('files that Git does not have', () => {
  const change = (path: string, text: string | null) => put(writer, path, text);
  const publish = (message: string) => { git(writer, 'add', '-A'); git(writer, 'commit', '-qm', message); git(writer, 'push', '-q', 'origin', 'main'); };

  test('a note written into a folder that takes the place of a note stays', async () => {
    change('gone.md/inside.md', 'A new note.\n'); publish('a folder now');
    git(reader, 'fetch', '-q', 'origin');
    put(reader, 'a.md', incoming['a.md']); put(reader, 'gone.md', null);
    put(reader, 'gone.md/inside.md', 'A new'); put(reader, 'gone.md/mine.md', 'My own note.\n');
    await sync();
    expect(read('gone.md/mine.md')).toBe('My own note.\n');
  }, 60_000);

  test('the same after a move that was killed, and a folder that holds nothing else gives the note its place back', async () => {
    change('gone.md/inside.md', 'A new note.\n'); publish('a folder now');
    store(`kill -9 $(ps -o ppid= -p $PPID) $PPID; cat`);
    expect(pullInChild('sync').signal).toBe('SIGKILL');
    rmSync(join(reader, '.git', 'index.lock'), { force: true });
    expect(read('gone.md/inside.md')).toBe('A new note.\n');
    store('grep -v v2');
    expect(await sync()).not.toBe('pulled');
    expect(read('gone.md')).toBe('Goes away.\n');
    store(`kill -9 $(ps -o ppid= -p $PPID) $PPID; cat`);
    expect(pullInChild('sync').signal).toBe('SIGKILL');
    rmSync(join(reader, '.git', 'index.lock'), { force: true });
    put(reader, 'gone.md/mine.md', 'My own note.\n');
    store('cat');
    await sync();
    expect(read('gone.md/mine.md')).toBe('My own note.\n');
  }, 60_000);

  test('a file written where a folder was stays', async () => {
    change('notes/deep.md', 'Deep.\n'); publish('a folder');
    expect(await sync()).toBe('pulled');
    change('notes/deep.md', null); change('a.md', 'Newest text.\n'); publish('no folder');
    git(reader, 'fetch', '-q', 'origin');
    put(reader, 'a.md', 'Newest text.\n'); rmSync(at('notes'), { recursive: true }); put(reader, 'notes', 'My own note.\n');
    await sync();
    expect(read('notes')).toBe('My own note.\n');
  }, 60_000);

  test('with nothing to pull, a note brought back from an older version stays', async () => {
    expect(await sync()).toBe('pulled');
    git(reader, 'rm', '-q', 'a.md'); git(reader, 'commit', '-qm', 'remove a');
    put(reader, 'a.md', incoming['a.md']);
    await sync();
    expect(read('a.md')).toBe(incoming['a.md']);
  }, 60_000);
});

const url = process.env.DATABASE_URL;
const engines: Array<[string, () => Promise<BrainEngine>]> = [['PGLite', async () => { const e = new PGLiteEngine(); await e.connect({}); return e as BrainEngine; }]];
if (url && process.env.GBRAIN_TEST_ALLOW_DATABASE_URL === '1') engines.push(['Postgres', async () => { const e = new PostgresEngine(); await e.connect({ database_url: url }); return e as unknown as BrainEngine; }]);

for (const [name, open] of engines) describe(`a managed checkout on ${name}`, () => {
  let engine: BrainEngine;
  beforeAll(async () => { engine = await open(); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });

  test('sources refresh: a download that fails leaves the pages as they were, and the next run completes', () => withRefreshFixture(engine, async f => {
    f.push('alpha/one.md', page('Alpha one', 'The upstream side.'));
    f.push('alpha/.gitattributes', '*.bin filter=store\n');
    const target = f.push('alpha/z.bin', 'v2\n');
    const filter = (smudge: string) => { for (const [key, value] of [['clean', 'cat'], ['required', 'true'], ['smudge', smudge]]) git(f.root, 'config', `filter.store.${key}`, value!); };
    filter('false');
    const before = f.head(), one = readFileSync(join(f.root, 'alpha/one.md'), 'utf8');
    const failed = await refreshWorktree(f.engine, f.alpha).catch(error => error);
    expect(failed.code).toBe('storage_error');
    expect(f.head()).toBe(before);
    expect(readFileSync(join(f.root, 'alpha/one.md'), 'utf8')).toBe(one);
    filter('cat');
    expect((await refreshWorktree(f.engine, f.alpha)).status).toBe('completed');
    expect(f.head()).toBe(target);
  }), 120_000);

  test('sources refresh gets past the files of a refresh that was killed', () => withRefreshFixture(engine, async f => {
    f.push('alpha/one.md', page('Alpha one', 'The upstream side.'));
    const target = f.push('alpha/two.md', page('Alpha two', 'A new note.'));
    writeFileSync(join(f.root, 'alpha/one.md'), page('Alpha one', 'The upstream side.'));
    writeFileSync(join(f.root, 'alpha/two.md'), page('Alpha two', 'A new note.').slice(0, 30));
    expect((await refreshWorktree(f.engine, f.alpha)).status).toBe('completed');
    expect(f.head()).toBe(target);
    expect(await f.lastCommit(f.alpha)).toBe(target);
  }), 120_000);

  test('sources refresh still refuses a page edited here', () => withRefreshFixture(engine, async f => {
    f.push('alpha/one.md', page('Alpha one', 'The upstream side.'));
    const mine = page('Alpha one', 'My own wording.');
    writeFileSync(join(f.root, 'alpha/one.md'), mine);
    const refused = await refreshWorktree(f.engine, f.alpha).catch(error => error);
    expect(refused.code).toBe('refresh_dirty');
    expect(readFileSync(join(f.root, 'alpha/one.md'), 'utf8')).toBe(mine);
  }), 120_000);
});
