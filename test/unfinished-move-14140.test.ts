/**
 * #14140: a fast-forward that stopped part-way (a full disk, a failed Git LFS download, a killed process) left incoming
 * files written, one of them cut short, under the old HEAD. To Git they were local edits: every later pull was refused,
 * and a commit in between published the cut-off notes. Seams: none; real repositories, a real write limit, a real
 * required filter and a real kill. The managed half runs on PGLite, and on Postgres with GBRAIN_TEST_ALLOW_DATABASE_URL=1.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { acquireCommitLock, commitAndPush, commitPathsLocked, pendingWriteThroughStillDirty, pullShared, readPendingWriteThrough } from '../src/core/git/commit-push.ts';
import { moveKeepingLocalFiles } from '../src/core/git/fast-forward.ts';
import { pullRepo, putBackUnfinished } from '../src/core/git-remote.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { refreshWorktree } from '../src/core/persistence/worktree-refresh.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { writeDerivedPageThrough } from '../src/core/cycle/derived-write-through.ts';
import { deletePageThrough, writePageThrough } from '../src/core/write-through.ts';
import { runLintCore } from '../src/commands/lint.ts';
import { appendTakesToPageMdFirst } from '../src/core/takes-write.ts';
import { writePageFile } from '../src/core/replace-file.ts';
import { addTakeToPage } from '../src/core/takes-write.ts';
import { writeTimelineEntryThrough } from '../src/core/timeline-write-through.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { page, withRefreshFixture } from './helpers/worktree-refresh-fixture.ts';

const MODULES = join(import.meta.dir, '..', 'src', 'core');
const LONG = 'A line about the garden.\n'.repeat(8_000);
const files = { 'a.md': 'Old text.\n', 'gone.md': 'Goes away.\n', 'long.md': LONG, 'other.md': 'Untouched upstream.\n', 'z.bin': 'v1\n', '.gitattributes': '*.bin filter=store\n' };
const incoming = { 'a.md': 'New text.\n', 'gone.md': null, 'long.md': `Today.\n${LONG}`, 'new/today.md': `A new note.\n${LONG}`, 'other.md': 'Untouched upstream.\n', 'z.bin': 'v2\n' };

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
  return inChild(script);
}

function inChild(script: string) {
  writeFileSync(join(dir, 'pull.ts'), script);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', 'git'), `#!/bin/bash
for command in $(cat ${JSON.stringify(join(dir, 'full'))} 2>/dev/null); do
  case " $* " in *" $command "*) trap '' XFSZ; ulimit -f 100;; esac
done
[ -e ${JSON.stringify(join(dir, 'calls'))} ] && echo "$*" >> ${JSON.stringify(join(dir, 'calls'))}
[ -e ${JSON.stringify(join(dir, 'unheard'))} ] && case " $* " in *" merge "*) exec >/dev/null 2>&1;; esac
real=${JSON.stringify(Bun.which('git')!)}
if [ -e ${JSON.stringify(join(dir, 'when'))} ] && [[ " $* " == *" $(cat ${JSON.stringify(join(dir, 'when'))}) "* ]]; then
  "$real" "$@"; code=$?; . ${JSON.stringify(join(dir, 'then'))} >/dev/null 2>&1; exit $code
fi
exec "$real" "$@"
`, { mode: 0o755 });
  return spawnSync(process.execPath, [join(dir, 'pull.ts')], { encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined } });
}

/** A commit of `path`, in a process of its own; what it printed. */
function commitInChild(path: string): string {
  return inChild(`const { commitAndPush } = await import(${JSON.stringify(join(MODULES, 'git/commit-push.ts'))});
await commitAndPush({ repo: ${JSON.stringify(reader)}, cwd: ${JSON.stringify(reader)}, paths: [${JSON.stringify(path)}], message: 'a commit' });`).stderr;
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
  git(reader, 'config', 'user.name', 'Example'); git(reader, 'config', 'user.email', 'example@example.invalid');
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
        expect(`${full.stdout}${full.stderr}`).toContain('long.md');
        expect(`${full.stdout}${full.stderr}`).toContain('the whole text is in Git');
      }
      fullDiskFor();
      expect(pullInChild(how).status).toBe(0);
      expectWhole();
    }, 60_000);

    test(`a disk that stays full, ${how}: a commit of another note goes through, one of the incomplete note is refused, and nothing is forgotten`, async () => {
      fullDiskFor('merge', 'checkout-index');
      expect(pullInChild(how).status).not.toBe(0);
      const cut = read('long.md');
      expect(cut).not.toBe(LONG);
      put(reader, 'mine.md', 'My own note.\n');
      git(reader, 'add', 'mine.md'); git(reader, 'commit', '-qm', 'my note');
      expect(commitInChild('long.md')).toContain('An earlier update of');
      expect(git(reader, 'show', 'HEAD:long.md')).toBe(LONG.trimEnd());
      fullDiskFor();
      expect(commitInChild('mine.md')).not.toContain('error');
      expect(contents(incoming)).toEqual(incoming);
      expect(read('mine.md')).toBe('My own note.\n');
      expect(status()).toBe('');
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

  for (const [what, edit, kept] of [['deleted', () => rmSync(at('long.md')), null], ['shortened', () => truncateSync(at('long.md'), 5_000), LONG.slice(0, 5_000)]] as const) {
    test(`an attachment that can't be written back yet: a note ${what} meanwhile is committed, and the attachment is not forgotten`, async () => {
      store('bash /not-installed');
      expect(pullInChild('sync').status).not.toBe(0);
      expect([read('long.md'), read('z.bin')]).toEqual([LONG, null]);
      edit();
      commitInChild('long.md');
      expect(git(reader, 'show', '--name-only', '--format=%s', 'HEAD').split('\n')).toEqual(['a commit', '', 'long.md']);
      expect(read('long.md')).toBe(kept);
      store('cat');
      await allowed(() => putBackUnfinished(reader, () => true));
      expect([read('long.md'), read('z.bin'), status()]).toEqual([kept, 'v1\n', '']);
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
    truncateSync(at('long.md'), 5_000);
    put(reader, 'mine.md', 'My own note.\n');
    const commit = (...paths: string[]) => allowed(() => commitAndPush({ repo: reader, cwd: reader, paths, message: 'my note' }));
    await expect(commit('new/today.md')).rejects.toThrow();
    await commit('mine.md', 'long.md');
    expect(git(reader, 'log', '--format=%s', '--no-merges', `${before}..HEAD`, '--not', tip)).toBe('my note');
    expect(git(reader, 'show', '--name-only', '--format=', git(reader, 'log', '--format=%H', '--grep=my note'))).toBe('mine.md');
    expect(await sync()).toBe('pulled');
    expect(contents(incoming)).toEqual(incoming);
    expect(read('mine.md')).toBe('My own note.\n');
    expect(status()).toBe('');
  }, 60_000);

  /** An update killed together with gbrain while it wrote the files, with room for everything since. */
  const killed = () => {
    store(`kill -9 $(ps -o ppid= -p $PPID) $PPID; cat`);
    expect(pullInChild('shared').signal).toBe('SIGKILL');
    store('cat');
  };
  const unlock = () => rmSync(join(reader, '.git', 'index.lock'), { force: true });

  test('the index lock of a killed Git: the next pull is refused and takes no file away', async () => {
    killed();
    writeFileSync(join(reader, '.git', 'index.lock'), '');
    const held = contents(incoming);
    expect(held['a.md']).toBe('New text.\n');
    for (const how of ['sync', 'shared'] as const) {
      const locked = pullInChild(how);
      expect(locked.status).not.toBe(0);
      expect(`${locked.stdout}${locked.stderr}`).toContain('index');
      expect(contents(incoming)).toEqual(held);
    }
    unlock();
    expect(pullInChild('shared').status).toBe(0);
    expectWhole();
  }, 60_000);

  /**
   * gbrain alone is killed; its Git waits with one file left to write until `go()`, and `over()` is when it has ended.
   * Without `completes` it writes to the pipe gbrain no longer reads, and can die of that before it moves the branch.
   */
  const outlived = async (completes: boolean) => {
    if (completes) writeFileSync(join(dir, 'unheard'), '');
    const marker = join(dir, 'go'), pidFile = join(dir, 'merge.pid');
    store(`echo $PPID > ${JSON.stringify(pidFile)}; kill -9 $(ps -o ppid= -p $PPID); while [ ! -e ${JSON.stringify(marker)} ]; do sleep 0.05; done; cat`);
    expect(pullInChild('shared').signal).toBe('SIGKILL');
    store('cat');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const runs = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect(runs()).toBe(true);
    return { go: () => writeFileSync(marker, ''), over: async () => { while (runs() || existsSync(join(reader, '.git', 'index.lock'))) await Bun.sleep(20); } };
  };

  for (const how of ['pull', 'commit'] as const) for (const completes of [true, false]) test(`a Git that ${completes ? 'completes' : 'goes on with'} the update after gbrain was killed: a second ${how} takes no file away, and everything arrives`, async () => {
    const git = await outlived(completes);
    try {
      const held = contents(incoming);
      expect(held['new/today.md']).toBe(incoming['new/today.md']);
      put(reader, 'other.md', 'My edit.\n');
      const said = how === 'pull' ? pullInChild('shared').stderr : commitInChild('other.md');
      expect(said).toContain('index');
      expect(contents(incoming)).toEqual({ ...held, 'other.md': 'My edit.\n' });
      put(reader, 'other.md', files['other.md']);
    } finally { git.go(); await git.over(); }
    if (completes) expectWhole();
    expect(pullInChild('shared').status).toBe(0);
    expectWhole();
  }, 60_000);

  for (const how of ['sync', 'shared'] as const) for (const completes of [true, false]) test(`a Git that ends ${completes ? '' : 'early '}while the next pull waits for it, ${how}: everything is there`, async () => {
    const git = await outlived(completes);
    const soon = spawn('bash', ['-c', `sleep 1.2; touch ${JSON.stringify(join(dir, 'go'))}`]);
    try { expect(pullInChild(how).status).toBe(0); } finally { soon.kill(); git.go(); await git.over(); }
    expectWhole();
  }, 60_000);

  for (const [what, edit, kept] of [
    ['shortened', () => truncateSync(at('long.md'), 5_000), () => read('long.md')!.length < 6_000],
    ['deleted', () => rmSync(at('long.md')), () => read('long.md') === null],
  ] as const) {
    test(`a note ${what} after the kill: a commit says that it was put back, and takes the edit made again`, async () => {
      killed(); unlock();
      edit();
      const first = await allowed(() => commitAndPush({ repo: reader, cwd: reader, paths: ['long.md'], message: 'a commit' })).then(() => '', (error: Error) => error.message);
      expect(first).toContain('long.md');
      expect(first).toContain('do that again');
      expect(first).toContain('Nothing was committed');
      expect(read('long.md')).toBe(git(reader, 'show', 'HEAD:long.md') + (files['long.md'].endsWith('\n') ? '\n' : ''));
      edit();
      commitInChild('long.md');
      expect(git(reader, 'log', '--format=%s', '--no-merges', 'HEAD', '--not', tip).split('\n')).toContain('a commit');
      expect(kept()).toBe(true);
    }, 60_000);

    test(`a note ${what} after the kill: a pull names it`, async () => {
      killed(); unlock();
      edit();
      const pulled = pullInChild('shared');
      expect(pulled.status).toBe(0);
      expect(pulled.stderr).toContain('long.md');
      expect(pulled.stderr).toContain('do that again');
      expectWhole();
    }, 60_000);
  }

  const inGbrain = (script: string) => inChild(`const { commitPathsLocked } = await import(${JSON.stringify(join(MODULES, 'git/commit-push.ts'))});
import { rmSync, writeFileSync, readFileSync } from 'node:fs';
const file = ${JSON.stringify(at('long.md'))}, commit = (opts = {}) => commitPathsLocked(${JSON.stringify(reader)}, ['long.md'], 'from gbrain', { lockWaitMs: 1000, ...opts });
${script}`);

  test('a note that gbrain deletes or shortens after the kill stays so, and is committed', async () => {
    for (const edit of ['rmSync(file); commit();', `writeFileSync(file, readFileSync(file, 'utf8').slice(0, 5_000)); commit();`, 'commit({ beforeCommit: () => rmSync(file) });']) {
      killed(); unlock();
      expect(inGbrain(edit).status).toBe(0);
      expect(git(reader, 'log', '--format=%s', '-1')).toBe('from gbrain');
      expect(read('long.md')?.length ?? 0).toBeLessThan(6_000);
      expect(read('a.md')).toBe(files['a.md']);
      git(reader, 'reset', '-q', '--hard', 'HEAD~1');
    }
  }, 60_000);

  const listed = (when: string) => writeFileSync(join(reader, '.git', 'brain-writethrough-pending.log'), `${when}\t"long.md"\n`);
  const long = () => git(reader, 'show', 'HEAD:long.md').length;
  const ownNote = () => `writeFileSync(${JSON.stringify(at('mine.md'))}, 'Mine.'); commitPathsLocked(${JSON.stringify(reader)}, ['mine.md'], 'from gbrain', { lockWaitMs: 1000 });`;
  const pendingOnes = () => allowed(() => commitAndPush({ repo: reader, cwd: reader, pending: true, message: 'what waited' }));

  test('a note still on the list of files to commit when the update was killed: no commit takes its cut-off text', async () => {
    const whole = long();
    killed(); unlock(); truncateSync(at('long.md'), 5_000); listed('2026-01-01T00:00:00.000Z');
    const said = inGbrain(ownNote());
    expect(said.status, said.stderr).toBe(0);
    expect(said.stderr).toContain('long.md');
    expect(git(reader, 'show', '--name-only', '--format=', 'HEAD')).toBe('mine.md');
    expect([long(), read('long.md')]).toEqual([whole, files['long.md']]);
    git(reader, 'reset', '-q', '--hard', 'HEAD~1');
    killed(); unlock(); truncateSync(at('long.md'), 5_000); listed('2026-01-01T00:00:00.000Z');
    await expect(pendingOnes()).rejects.toThrow('long.md');
    await pendingOnes();
    expect([long(), read('long.md')]).toEqual([incoming['long.md']!.trimEnd().length, incoming['long.md']]);
  }, 60_000);

  test('a note gbrain shortened after the kill and could not commit then is committed as it wrote it', async () => {
    for (const how of ['along', 'alone'] as const) {
      killed(); unlock(); writePageFile(at('long.md'), files['long.md'].slice(0, 5_000), null); listed(new Date().toISOString());
      if (how === 'along') expect(inGbrain(ownNote()).status).toBe(0); else await pendingOnes();
      expect(git(reader, 'log', '--format=%s', '--no-merges', '-1', '--', 'long.md')).toBe(how === 'along' ? 'from gbrain (+1 pending write-through file(s))' : 'what waited');
      git(reader, 'reset', '-q', '--hard', 'HEAD~1');
    }
  }, 60_000);

  test('after the update landed, a note brought back to the incoming version is the person\'s, whatever was committed since', async () => {
    git(reader, 'fetch', '-q'); noteOfKilled();
    git(reader, 'merge', '-q', '--ff-only', 'origin/main');
    git(reader, 'revert', '--no-edit', 'HEAD');
    put(reader, 'new/today.md', incoming['new/today.md']); put(reader, 'a.md', incoming['a.md']);
    expect(commitInChild('a.md')).not.toContain('error');
    expect([read('new/today.md'), read('a.md')]).toEqual([incoming['new/today.md'], incoming['a.md']]);
  }, 60_000);

  test('a note that takes the place of a folder: the folder comes back when the download fails', async () => {
    put(writer, 'notes/old.md', 'In a folder.\n'); git(writer, 'add', '-A'); git(writer, 'commit', '-qm', 'a folder'); git(writer, 'push', '-q', 'origin', 'main');
    expect(await sync()).toBe('pulled');
    rmSync(join(writer, 'notes'), { recursive: true }); put(writer, 'notes', 'A note now.\n'); put(writer, 'z.bin', 'v3\n');
    git(writer, 'add', '-A'); git(writer, 'commit', '-qm', 'a note'); git(writer, 'push', '-q', 'origin', 'main');
    store('grep -v v3');
    expect(await sync()).not.toBe('pulled');
    expect([read('notes/old.md'), status()]).toEqual(['In a folder.\n', '']);
    store('cat');
    expect(await sync()).toBe('pulled');
    expect([read('notes'), status()]).toEqual(['A note now.\n', '']);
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

/** gbrain's note of a move that was killed, with none of the incoming files the person's own. */
const noteOfKilled = (root = reader, to = tip) => writeFileSync(join(root, '.git', 'gbrain-unfinished-move.json'), JSON.stringify({ from: git(root, 'rev-parse', 'HEAD'), to, own: [] }));

describe('incoming files that are staged already', () => {
  const ways = { sync: () => sync(), shared: () => allowed(() => pullShared(reader)).then(pulled => pulled.status as string) };
  for (const [how, pull] of Object.entries(ways)) {
    test(`a new note taken from the remote early stays, ${how}`, async () => {
      git(reader, 'fetch', '-q'); git(reader, 'checkout', '-q', 'origin/main', '--', 'new/today.md');
      await pull();
      expectWhole();
    }, 60_000);

    test(`a squashed merge that is not committed yet stays, ${how}`, async () => {
      git(reader, 'fetch', '-q'); git(reader, 'merge', '-q', '--squash', 'origin/main');
      await pull();
      expectWhole();
    }, 60_000);

    test(`a move that stopped only before the branch, ${how}: the next pull has every file`, async () => {
      const lock = join(reader, '.git', 'refs', 'heads', 'main.lock');
      writeFileSync(lock, '');
      expect(pullInChild(how as 'sync' | 'shared').status).not.toBe(0);
      expect(contents(incoming)).toEqual(incoming);
      rmSync(lock);
      await pull();
      expectWhole();
    }, 60_000);
  }

  for (const how of ['sync', 'shared'] as const) {
    test(`a staged note stays while Git cannot say what changed, ${how}`, async () => {
      git(reader, 'fetch', '-q'); git(reader, 'checkout', 'origin/main', '--', 'new/today.md');
      store('cat'); git(reader, 'config', 'filter.store.clean', 'false');
      utimesSync(at('z.bin'), 1, 1);
      noteOfKilled();
      expect(pullInChild(how).stderr).toContain("can't say");
      expect(read('new/today.md')).toBe(incoming['new/today.md']);
      store('cat'); git(reader, 'status');
      expect(pullInChild(how).status).toBe(0);
      expectWhole();
    });

    test(`a new note named with git add -N stays, ${how}`, async () => {
      put(reader, 'new/today.md', incoming['new/today.md']); git(reader, 'add', '-N', 'new/today.md');
      git(reader, 'fetch', '-q'); noteOfKilled();
      pullInChild(how);
      expect(read('new/today.md')).toBe(incoming['new/today.md']);
    });

    test(`a missing file that the next update does not write is not forgotten, ${how}`, async () => {
      store('false');
      expect(pullInChild(how).status).not.toBe(0);
      expect(read('z.bin')).toBe(null);
      put(writer, 'z.bin', files['z.bin']); git(writer, 'commit', '-qam', 'z.bin as before'); git(writer, 'push', '-q', 'origin', 'main');
      const next = pullInChild(how);
      expect([next.status === 0, next.stderr.includes('z.bin')]).toEqual([false, true]);
      store('cat');
      expect(pullInChild(how).status).toBe(0);
      expect([head(), contents({ ...incoming, 'z.bin': null }), status()]).toEqual([git(writer, 'rev-parse', 'HEAD'), { ...incoming, 'z.bin': files['z.bin'] }, '']);
    });
  }

  test('while Git cannot say what a killed update left, a commit is refused, and later nothing was forgotten', async () => {
    git(reader, 'fetch', '-q');
    noteOfKilled();
    writeFileSync(at('long.md'), incoming['long.md'].slice(0, 5_000));
    store('cat'); git(reader, 'config', 'filter.store.clean', 'false'); utimesSync(at('z.bin'), 1, 1);
    writeFileSync(at('a.md'), 'Edited.\n');
    expect(commitInChild('long.md')).toContain("can't say");
    expect(git(reader, 'log', '--format=%s', '-1')).toBe('one');
    store('cat');
    expect(commitInChild('a.md')).toContain('put it back');
    expect([read('long.md'), read('a.md')]).toEqual([files['long.md'], 'Edited.\n']);
  });

  test('the scheduled pull that waits for a staged note takes nothing away', async () => {
    git(reader, 'fetch', '-q'); git(reader, 'checkout', '-q', 'origin/main', '--', 'new/today.md');
    await allowed(() => pullShared(reader, { requireClean: true }));
    expect(read('new/today.md')).toBe(incoming['new/today.md']);
  }, 60_000);
});

describe("the person's own copies of incoming files", () => {
  const own = { 'a.md': incoming['a.md'], 'new/today.md': incoming['new/today.md'], 'long.md': incoming['long.md'].slice(0, 5_000), 'gone.md': null };
  const mine = () => { for (const [path, text] of Object.entries(own)) put(reader, path, text); };

  for (const how of ['sync', 'shared'] as const) test(`stay when the download fails, ${how}`, async () => {
    store('false'); mine();
    pullInChild(how);
    expect(head()).not.toBe(tip);
    expect(contents(own)).toEqual(own);
  }, 60_000);

  for (const how of ['sync', 'shared'] as const) test(`a new note that is the incoming one stays when the download fails, and the next pull completes, ${how}`, async () => {
    store('false'); put(reader, 'new/today.md', own['new/today.md']);
    pullInChild(how);
    expect(read('new/today.md')).toBe(own['new/today.md']);
    store('cat');
    expect(pullInChild(how).status).toBe(0);
    expectWhole();
  }, 60_000);

  test('stay when the scheduled pull finds no network', async () => {
    git(reader, 'fetch', '-q'); mine();
    git(reader, 'remote', 'set-url', 'origin', join(dir, 'away.git'));
    expect((await allowed(() => pullShared(reader, { requireClean: true }))).status).toBe('skipped_dirty');
    expect(contents(own)).toEqual(own);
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

  test('a linked folder in the path of an incoming note: the file behind it stays', async () => {
    const outside = join(dir, 'outside');
    mkdirSync(outside); writeFileSync(join(outside, 'today.md'), incoming['new/today.md']);
    git(reader, 'fetch', '-q', 'origin');
    put(reader, 'a.md', incoming['a.md']);
    symlinkSync(outside, at('new'));
    await sync();
    expect(readFileSync(join(outside, 'today.md'), 'utf8')).toBe(incoming['new/today.md']);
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

describe('what an update that stopped left in less usual folders', () => {
  const publish = (message: string) => { git(writer, 'add', '-A'); git(writer, 'commit', '-qm', message); git(writer, 'push', '-q', 'origin', 'main'); };
  const push = () => inChild(`const { workspacePush } = await import(${JSON.stringify(join(MODULES, 'workspace-push.ts'))});
console.log(JSON.stringify(await workspacePush({ dir: ${JSON.stringify(reader)}, allowUnverifiedRemote: true })));`).stdout;
  const remote = (path: string) => git(join(dir, 'remote.git'), 'show', `main:${path}`);

  test('a folder that was moved and has a link under its old name: its notes come back', async () => {
    for (const n of [1, 2, 3]) put(writer, `people/p${n}.md`, `Person ${n}.\n`);
    publish('people');
    expect(await sync()).toBe('pulled');
    const people = Object.fromEntries([1, 2, 3].map(n => [`people/p${n}.md`, `Person ${n}.\n`]));
    mkdirSync(join(writer, 'contacts')); renameSync(join(writer, 'people'), join(writer, 'contacts/people')); symlinkSync('contacts/people', join(writer, 'people'));
    put(writer, 'z.bin', 'v3\n'); publish('moved');
    store('grep -v v3');
    expect(await sync()).not.toBe('pulled');
    expect([contents(people), status()]).toEqual([people, '']);
    store('cat');
    expect(await sync()).toBe('pulled');
    expect([contents(people), read('contacts/people/p1.md'), status()]).toEqual([people, 'Person 1.\n', '']);
  }, 60_000);

  test.skipIf(process.platform !== 'linux')('a name that is not UTF-8: gbrain does not say that the file is back, and no commit takes its cut-off text', async () => {
    const latin = (root: string, name: string) => Buffer.concat([Buffer.from(`${root}/notes/`), Buffer.from(name, 'latin1')]);
    put(writer, 'notes/plain.md', 'Plain.\n'); writeFileSync(latin(writer, 'caf\xe9.md'), LONG); publish('an old archive');
    expect(await sync()).toBe('pulled');
    writeFileSync(latin(writer, 'caf\xe9.md'), `Today.\n${LONG}`); writeFileSync(latin(writer, 'th\xe9.md'), `Tea.\n${LONG}`); publish('both');
    fullDiskFor('merge');
    const full = pullInChild('sync');
    expect(`${full.stdout}${full.stderr}`).toContain('could not be put back yet');
    fullDiskFor();
    put(reader, 'notes/mine.md', 'My own note.\n');
    const refused = commitInChild('notes');
    expect(refused).toContain('not UTF-8');
    expect(git(reader, 'log', '--format=%s', '-1')).toBe('an old archive');
    execFileSync('bash', ['-c', `cd ${JSON.stringify(reader)} && git checkout -q HEAD -- notes/caf*.md && rm -f notes/th*.md`]);
    expect(commitInChild('notes')).not.toContain('error');
    expect(pullInChild('shared').status).toBe(0);
    expect(readFileSync(latin(reader, 'caf\xe9.md'), 'utf8')).toBe(`Today.\n${LONG}`);
    expect(readFileSync(latin(reader, 'th\xe9.md'), 'utf8')).toBe(`Tea.\n${LONG}`);
  }, 60_000);

  test('the first update of a clone that was empty', async () => {
    const empty = join(dir, 'empty.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', empty]);
    rmSync(reader, { recursive: true }); execFileSync('git', ['clone', '-q', empty, reader], { stdio: 'ignore' });
    git(writer, 'push', '-q', empty, 'main');
    fullDiskFor('merge');
    const full = pullInChild('sync');
    expect(`${full.stdout}${full.stderr}`).toContain('put back');
    expect(contents(incoming)).toEqual(Object.fromEntries(Object.keys(incoming).map(path => [path, null])));
    fullDiskFor();
    // Here `git merge` leaves the files to another Git.
    store(`merge=$(ps -o ppid= -p $PPID); kill -9 $(ps -o ppid= -p $merge) $merge $PPID; cat`);
    expect(pullInChild('sync').signal).toBe('SIGKILL');
    rmSync(join(reader, '.git', 'index.lock'), { force: true });
    store('cat');
    expect(read('long.md')).toBe(incoming['long.md']);
    truncateSync(at('long.md'), 5_000);
    expect(pullInChild('sync').status).toBe(0);
    expectWhole();
  }, 60_000);

  test('gbrain sources push publishes none of the cut-off text', async () => {
    fullDiskFor('merge', 'checkout-index');
    expect(pullInChild('shared').status).not.toBe(0);
    put(reader, 'mine.md', 'My own note.\n');
    expect(JSON.parse(push())).toMatchObject({ ok: false, code: 'storage_error' });
    expect(git(reader, 'log', '--format=%s', '-1')).toBe('one');
    fullDiskFor();
    expect(JSON.parse(push()).reason).toContain('gbrain put it back');
    expect(JSON.parse(push())).toMatchObject({ ok: true });
    expect([remote('long.md'), remote('mine.md')]).toEqual([incoming['long.md'].trimEnd(), 'My own note.']);
  }, 60_000);

  test('a commit that reached the remote is not called failed when the files here still wait for room', async () => {
    fullDiskFor('merge', 'checkout-index');
    expect(pullInChild('shared').status).not.toBe(0);
    put(writer, 'long.md', `${incoming['long.md']}More.\n`); publish('three');
    put(reader, 'mine.md', 'My own note.\n'); git(reader, 'add', 'mine.md'); git(reader, 'commit', '-qm', 'my note');
    const pushed = inChild(`const { commitAndPush } = await import(${JSON.stringify(join(MODULES, 'git/commit-push.ts'))});
console.log(JSON.stringify(await commitAndPush({ repo: ${JSON.stringify(reader)}, cwd: ${JSON.stringify(reader)}, paths: [], pushOnly: true })));`);
    expect(JSON.parse(pushed.stdout)).toMatchObject({ checkout: 'lagging' });
    expect(remote('mine.md')).toBe('My own note.');
  }, 60_000);

  test('notes that Git never reached: an edit made since stays, committed or not, also after the next update that fails', async () => {
    const file = `${LONG}End.\n`, commit = (text: string) => { put(reader, 'zz.md', text); return commitInChild('zz.md'); };
    store('cat');
    put(writer, 'zz.md', file); publish('three');
    expect(await sync()).toBe('pulled');
    put(writer, 'zz.md', `Today.\n${file}`); put(writer, 'z.bin', 'v3\n'); publish('four');
    store('bash /not-installed');
    expect(pullInChild('sync').status).not.toBe(0);
    expect([read('zz.md'), read('z.bin')]).toEqual([file, null]);
    put(reader, 'zz.md', file.slice(0, 8_000));
    expect(pullInChild('sync').status).not.toBe(0);
    expect(read('zz.md')).toBe(file.slice(0, 8_000));
    for (const length of [5_000, 3_000]) {
      expect(commit(file.slice(0, length))).not.toContain('put it back');
      expect([read('zz.md'), git(reader, 'show', 'HEAD:zz.md')]).toEqual([file.slice(0, length), file.slice(0, length).trimEnd()]);
      expect(pullInChild('sync').status).not.toBe(0);
      expect(read('zz.md')).toBe(file.slice(0, length));
    }
  }, 60_000);

  test('an attachment that nothing could judge while its download failed is not forgotten', async () => {
    store('bash /not-installed'); git(reader, 'config', 'filter.store.clean', 'tr A-Z a-z');
    noteOfKilled();
    git(reader, 'fetch', '-q'); writeFileSync(at('z.bin'), 'V'); rmSync(at('long.md'));
    put(reader, 'mine.md', 'My own note.\n');
    fullDiskFor('checkout-index');
    commitInChild('mine.md');
    expect([read('z.bin'), read('long.md') === LONG]).toEqual(['V', false]);
    fullDiskFor(); git(reader, 'config', 'filter.store.smudge', 'tr a-z A-Z');
    expect(commitInChild('z.bin')).toContain('An earlier update of');
    expect([read('z.bin'), git(reader, 'show', 'HEAD:z.bin')]).toEqual(['V1\n', 'v1']);
  }, 60_000);

  for (const how of ['full disk', 'kill'] as const) test(`a note the person had deleted before the update, ${how}: it stays deleted, and the commit takes only that`, async () => {
    rmSync(at('long.md'));
    if (how === 'full disk') {
      fullDiskFor('merge');
      expect(pullInChild('sync').status).not.toBe(0);
      expect(read('long.md')).toBeNull();
      fullDiskFor();
    } else {
      store(`kill -9 $(ps -o ppid= -p $PPID) $PPID; cat`);
      expect(pullInChild('sync').signal).toBe('SIGKILL');
      rmSync(join(reader, '.git', 'index.lock'), { force: true });
      store('cat');
      expect(read('long.md')).toBe(incoming['long.md']);
      truncateSync(at('long.md'), 5_000);
    }
    expect(commitInChild('long.md')).not.toContain('long.md was missing');
    expect(read('long.md')).toBeNull();
    expect(git(reader, 'log', '-1', '--diff-filter=D', '--name-only', '--format=', '--', 'long.md')).toBe('long.md');
  }, 60_000);

  test('a commit that reached the remote is not called failed while Git can\'t write the incoming files', async () => {
    store('bash /not-installed');
    for (const text of ['One.\n', 'Two.\n']) {
      put(reader, 'mine.md', text);
      const pushed = inChild(`const { commitAndPush } = await import(${JSON.stringify(join(MODULES, 'git/commit-push.ts'))});
console.log(JSON.stringify(await commitAndPush({ repo: ${JSON.stringify(reader)}, cwd: ${JSON.stringify(reader)}, paths: ['mine.md'], message: 'my note' })));`);
      expect(JSON.parse(pushed.stdout)).toMatchObject({ outcome: 'pushed_checkout_lagging', checkout: 'lagging', lagging_reason: expect.stringContaining('could not fast-forward') });
      expect(remote('mine.md')).toBe(text.trim());
    }
  }, 60_000);

  for (const how of ['at once', 'after a kill']) test(`a move back to an older commit that stopped: the notes are put back ${how}`, async () => {
    const older = head();
    expect(await sync()).toBe('pulled');
    if (how === 'at once') {
      store('grep -v v1');
      expect(moveKeepingLocalFiles(reader, older, () => { const ran = spawnSync('git', ['-C', reader, 'checkout', '-q', '-B', 'main', older], { encoding: 'utf8' }); return { code: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr }; }).unfinished?.message).toContain('put back');
      store('cat');
    } else {
      noteOfKilled(reader, older); put(reader, 'a.md', files['a.md']); put(reader, 'long.md', LONG.slice(0, 1_000)); put(reader, 'new/today.md', null);
      await putBackUnfinished(reader, () => true);
    }
    expectWhole();
  }, 60_000);

  /** What somebody else's Git does in `reader` right after gbrain's `git status`. */
  const afterStatus = (then: string) => { writeFileSync(join(dir, 'then'), then); writeFileSync(join(dir, 'when'), 'status'); };

  test('somebody changes to another branch while gbrain looks: its notes stay', async () => {
    put(writer, 'back.md', 'Came back.\n'); publish('with');
    git(reader, 'pull', '-q'); git(reader, 'branch', 'earlier');
    put(writer, 'back.md', null); publish('without');
    git(reader, 'pull', '-q');
    put(writer, 'back.md', 'Came back.\n'); put(writer, 'a.md', 'Newest text.\n'); publish('with again');
    git(reader, 'fetch', '-q'); noteOfKilled(reader, git(writer, 'rev-parse', 'HEAD'));
    afterStatus(`rm ${JSON.stringify(join(dir, 'when'))}; "$real" -C ${JSON.stringify(reader)} switch -q earlier`);
    inChild(`const { putBackUnfinished } = await import(${JSON.stringify(join(MODULES, 'git-remote.ts'))}); await putBackUnfinished(${JSON.stringify(reader)}, () => true);`);
    expect([git(reader, 'branch', '--show-current'), read('back.md'), status()]).toEqual(['earlier', 'Came back.\n', '']);
  }, 60_000);

  test('somebody keeps committing while gbrain looks: it stops, and the next update puts the notes back', async () => {
    git(reader, 'fetch', '-q'); noteOfKilled(); put(reader, 'a.md', incoming['a.md']);
    afterStatus(`"$real" -C ${JSON.stringify(reader)} commit -q --allow-empty -m more`);
    expect(pullInChild('shared').stderr).toContain('kept changing');
    expect(read('a.md')).toBe(incoming['a.md']);
    rmSync(join(dir, 'when'));
    await putBackUnfinished(reader, () => true);
    expect([read('a.md'), status()]).toEqual([files['a.md'], '']);
  }, 60_000);

  test('many notes are put back with few Git calls', async () => {
    for (let n = 0; n < 60; n++) put(writer, `many/n${n}.md`, `Note ${n}.\n`);
    put(writer, 'z.bin', 'v3\n'); publish('many');
    store('grep -v v3');
    writeFileSync(join(dir, 'calls'), '');
    expect(pullInChild('shared').status).not.toBe(0);
    expect([existsSync(at('many')), status()]).toEqual([false, '']);
    expect(readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(call => call.includes('cat-file')).length).toBeLessThan(10);
  }, 60_000);

  test('while another gbrain is updating the folder, its files are not waited for', async () => {
    git(reader, 'fetch', '-q'); noteOfKilled(); put(reader, 'a.md', incoming['a.md']);
    const lock = acquireCommitLock(reader), started = Date.now();
    try {
      expect((await allowed(() => pullShared(reader, { requireClean: true }))).status).toBe('skipped_dirty');
      await putBackUnfinished(reader, () => true);
    } finally { lock.release(); }
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(read('a.md')).toBe(incoming['a.md']);
    await putBackUnfinished(reader, () => true);
    expect(read('a.md')).toBe(files['a.md']);
  }, 60_000);
});

const url = process.env.DATABASE_URL;
const engines: Array<[string, () => Promise<BrainEngine>]> = [['PGLite', async () => { const e = new PGLiteEngine(); await e.connect({}); return e as BrainEngine; }]];
if (url && process.env.GBRAIN_TEST_ALLOW_DATABASE_URL === '1') engines.push(['Postgres', async () => { assertSafeE2eDatabaseUrl(url); const e = new PostgresEngine(); await e.connect({ database_url: url }); return e as unknown as BrainEngine; }]);

for (const databaseUrl of engines.length > 1 ? [undefined, url] : [undefined]) test(`${databaseUrl ? 'Postgres' : 'PGLite'}: a sync of the working tree does not take a note that an update left cut short, and takes the whole one later`, async () => {
  const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
  try {
    const source = 'unfinished-14140';
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [source, reader]);
    const run = () => allowed(() => performSync(engine, { sourceId: source, repoPath: reader, noPull: true, noEmbed: true, noExtract: true, workingTree: true }));
    const saved = async () => (await engine.executeRaw<{ body: string }>(`SELECT compiled_truth AS body FROM pages WHERE slug = 'long' AND source_id = $1`, [source]))[0]?.body.length;
    await run();
    expect(await saved()).toBe(LONG.trimEnd().length);
    fullDiskFor('merge', 'checkout-index');
    expect(pullInChild('sync').status).not.toBe(0);
    await withEnv({ PATH: `${join(dir, 'bin')}:${process.env.PATH}` }, async () => {
      const error = await run().then(() => null, (e: Error & { code?: string }) => e);
      expect(error?.code).toBe('storage_error');
      expect(await saved()).toBe(LONG.trimEnd().length);
      fullDiskFor();
      await run();
    });
    expect(await saved()).toBe(LONG.trimEnd().length);
    expect(status()).toBe('');
  } finally { await close(); }
}, 120_000);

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
    git(f.root, 'fetch', '-q'); noteOfKilled(f.root, target);
    writeFileSync(join(f.root, 'alpha/one.md'), page('Alpha one', 'The upstream side.'));
    writeFileSync(join(f.root, 'alpha/two.md'), page('Alpha two', 'A new note.').slice(0, 30));
    expect((await refreshWorktree(f.engine, f.alpha)).status).toBe('completed');
    expect(f.head()).toBe(target);
    expect(await f.lastCommit(f.alpha)).toBe(target);
  }), 120_000);

  test('sources refresh still refuses a page edited here', () => withRefreshFixture(engine, async f => {
    f.push('alpha/one.md', page('Alpha one', 'The upstream side.'));
    const mine = page('Alpha one', 'My own wording.'), same = page('Alpha one', 'The upstream side.');
    writeFileSync(join(f.root, 'alpha/one.md'), mine);
    const refused = await refreshWorktree(f.engine, f.alpha).catch(error => error);
    expect(refused.code).toBe('refresh_dirty');
    expect(readFileSync(join(f.root, 'alpha/one.md'), 'utf8')).toBe(mine);
    writeFileSync(join(f.root, 'alpha/one.md'), same); // already the incoming text: nothing to lose, so the refresh goes on
    expect((await refreshWorktree(f.engine, f.alpha)).status).toBe('completed');
    expect(readFileSync(join(f.root, 'alpha/one.md'), 'utf8')).toBe(same);
  }), 120_000);
});

/** Git's `post-commit` hook as `gbrain sources harden` marks it, without its push. */
const hardened = () => writeFileSync(join(reader, '.git', 'hooks', 'post-commit'), '#!/usr/bin/env bash\n# gbrain brain-durability post-commit hook (v0.42.44+)\nexit 0\n', { mode: 0o755 });
const onRemote = (path: string) => { const shown = spawnSync('git', ['-C', join(dir, 'remote.git'), 'show', `main:${path}`], { encoding: 'utf8' }); return shown.status === 0 ? shown.stdout : null; };
/** An update was killed, and Git cannot start the filter it needs to say what was left. */
const filterGone = () => { git(reader, 'fetch', '-q'); noteOfKilled(); store('no-such-program'); git(reader, 'config', 'filter.store.clean', 'no-such-program'); utimesSync(at('z.bin'), 1, 1); };

/** The notes' own filter, which Git must run, is the program `clean`. */
const notesFilter = (clean: string) => {
  writeFileSync(join(reader, '.git', 'info', 'attributes'), '*.md filter=notes\n');
  git(reader, 'config', 'filter.notes.clean', clean); git(reader, 'config', 'filter.notes.smudge', 'cat'); git(reader, 'config', 'filter.notes.required', 'true');
};

/** Git's index is newer than every note, so `git status` needs no filter to answer for a note whose size changed. */
const settled = () => { for (const path of git(reader, 'ls-files').split('\n').filter(Boolean)) if (existsSync(at(path))) utimesSync(at(path), 1, 1); git(reader, 'update-index', '--refresh'); };
const objects = (mode: string) => execFileSync('chmod', ['-R', mode, join(reader, '.git', 'objects')]);

const obstacles: Record<string, [() => void, () => void]> = {
  ...(process.getuid?.() ? { 'Git cannot write into its folder': [() => objects('a-w'), () => objects('u+w')] } : {}),
  'their own filter cannot start': [() => { settled(); notesFilter('no-such-program'); }, () => notesFilter('cat')],
  'the filter of its attachments cannot start': [filterGone, () => store('cat')],
  'a merge is open': [() => writeFileSync(join(reader, '.git', 'MERGE_HEAD'), `${head()}\n`), () => rmSync(join(reader, '.git', 'MERGE_HEAD'))],
};
for (const databaseUrl of engines.length > 1 ? [undefined, url] : [undefined]) for (const [why, [begin, end]] of Object.entries(obstacles)) {
  test(`${databaseUrl ? 'Postgres' : 'PGLite'}: pages saved and deleted while ${why} are committed and pushed later`, async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      await allowed(async () => {
        const source = 'later-14140';
        await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [source, reader]);
        await performSync(engine, { sourceId: source, repoPath: reader, noPull: true, noEmbed: true, noExtract: true });
        await engine.putPage('notes/fresh', { type: 'note', title: 'Fresh', compiled_truth: 'A fresh note.', timeline: '', frontmatter: {} }, { sourceId: source });
        hardened(); begin();
        expect((await deletePageThrough(engine, 'other', { sourceId: source })).removed).toBe(true);
        expect((await writePageThrough(engine, 'notes/fresh', { sourceId: source })).written).toBe(true);
        expect([read('other.md'), read('notes/fresh.md')?.includes('A fresh note.'), git(reader, 'log', '--format=%h', 'HEAD', '--', 'notes/fresh.md').trim()]).toEqual([null, true, '']);
        try { commitAndPush({ repo: reader, cwd: reader, pending: true, message: 'too early' }); } catch { /* refused, or the part that Git can commit */ }
        end();
        commitAndPush({ repo: reader, cwd: reader, pending: true, message: 'what waited' });
        expect([onRemote('other.md'), onRemote('notes/fresh.md')?.includes('A fresh note.')]).toEqual([null, true]);
        expect(status()).toBe('');
      });
    } finally { await disposePersistenceConsumer(engine); await close(); }
  }, 120_000);
}

test('a note that gbrain changes only inside its commit is not listed for later before that', async () => {
  filterGone(); truncateSync(at('long.md'), 5_000);
  const ran = inChild(`const { commitPathsLocked, readPendingWriteThrough } = await import(${JSON.stringify(join(MODULES, 'git/commit-push.ts'))});
try { commitPathsLocked(${JSON.stringify(reader)}, ['long.md'], 'from gbrain', { lockWaitMs: 1000, beforeCommit: () => console.log('changed it') }); } catch (e) { console.log(e.code); }
console.log(JSON.stringify(readPendingWriteThrough(${JSON.stringify(reader)})));`);
  expect(ran.stdout.trim().split('\n')).toEqual(['storage_error', '[]']);
  store('cat');
  await allowed(() => pullShared(reader));
  expect(read('long.md')).toBe(incoming['long.md']);
}, 60_000);

test('the list of files to commit stays and grows while Git cannot read the state of the folder, and is committed later', async () => {
  git(reader, 'pull', '-q');
  put(reader, 'a.md', 'New note.\n'); put(reader, 'mine.md', 'Mine.\n');
  writeFileSync(join(reader, '.git', 'brain-writethrough-pending.log'), `${new Date().toISOString()}\t"a.md"\n`);
  writeFileSync(join(reader, '.git', 'info', 'attributes'), 'a.md filter=notes\n');
  git(reader, 'config', 'filter.notes.clean', 'no-such-program'); git(reader, 'config', 'filter.notes.required', 'true');
  const pending = () => allowed(() => commitAndPush({ repo: reader, cwd: reader, pending: true, message: 'what waited' }));
  await expect(pending()).rejects.toThrow('git status failed');
  rmSync(at('other.md'));
  for (const path of ['mine.md', 'other.md']) expect(() => commitPathsLocked(reader, [path], 'from gbrain', { lockWaitMs: 1000 })).toThrow(expect.objectContaining({ code: 'git_unavailable' }));
  expect(readPendingWriteThrough(reader).map(entry => entry.path).sort()).toEqual(['a.md', 'mine.md', 'other.md']);
  git(reader, 'config', 'filter.notes.clean', 'cat');
  await pending();
  expect([onRemote('a.md'), onRemote('mine.md'), onRemote('other.md')]).toEqual(['New note.\n', 'Mine.\n', null]);
  expect(readPendingWriteThrough(reader)).toEqual([]);
}, 60_000);

for (const databaseUrl of engines.length > 1 ? [undefined, url] : [undefined]) describe(`${databaseUrl ? 'Postgres' : 'PGLite'}: pages gbrain changes after an update was killed`, () => {
  const source = 'after-kill-14140';
  const withKilled = async (run: (engine: BrainEngine) => Promise<void>) => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      await allowed(async () => {
        await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [source, reader]);
        await performSync(engine, { sourceId: source, repoPath: reader, noPull: true, noEmbed: true, noExtract: true });
        store(`kill -9 $(ps -o ppid= -p $PPID) $PPID; cat`);
        expect(pullInChild('shared').signal).toBe('SIGKILL');
        store('cat');
        writeFileSync(join(reader, '.git', 'index.lock'), '');
        await run(engine);
      });
    } finally { await disposePersistenceConsumer(engine); await close(); }
  };
  const unlock = () => rmSync(join(reader, '.git', 'index.lock'), { force: true });

  for (const commits of [true, false]) test(`a page it deletes stays deleted, ${commits ? 'where it commits' : 'where it does not commit'}, also with the clock set back`, () => withKilled(async engine => {
    if (commits) hardened();
    const later = Date.now() / 1000 + 3_600;
    utimesSync(join(reader, '.git', 'gbrain-unfinished-move.json'), later, later);
    expect(read('a.md')).toBe(incoming['a.md']);
    expect((await deletePageThrough(engine, 'a', { sourceId: source })).removed).toBe(true);
    unlock();
    await putBackUnfinished(reader, () => true);
    expect([read('a.md'), read('long.md')]).toEqual([null, files['long.md']]);
    commitPathsLocked(reader, ['mine.md'], 'from gbrain', { lockWaitMs: 1000, beforeCommit: () => put(reader, 'mine.md', 'Mine.\n') });
    if (!commits) commitPathsLocked(reader, ['a.md'], 'from gbrain', { lockWaitMs: 1000 });
    expect(read('a.md')).toBe(null);
    expect(git(reader, 'log', '--format=', '--name-status', '--no-merges', '-1', '--', 'a.md')).toBe('D\ta.md');
  }), 120_000);

  test('a save that gbrain takes back leaves the file to the next update', () => withKilled(async () => {
    truncateSync(at('long.md'), 5_000);
    const cut = read('long.md')!, saved = `${cut}More.\n`;
    writePageFile(at('long.md'), saved, sha256(cut)); writePageFile(at('long.md'), cut, sha256(saved));
    unlock();
    await putBackUnfinished(reader, () => true);
    expect(read('long.md')).toBe(files['long.md']);
  }), 120_000);

  test('an entry or a take goes into the whole note, not into what the update left of it', () => withKilled(async engine => {
    unlock(); truncateSync(at('long.md'), 5_000);
    expect((await writeTimelineEntryThrough(engine, 'long', source, { date: '2026-12-30', source: 'test', summary: 'Planted bulbs.', detail: '' })).handled).toBe(true);
    expect(read('long.md')).toContain(LONG.trimEnd());
    expect(read('long.md')).toContain('Planted bulbs.');
    writeFileSync(join(reader, '.git', 'gbrain-unfinished-move.json'), JSON.stringify({ from: head(), to: tip, own: ['long.md'] }));
    put(reader, 'a.md', 'New te');
    await addTakeToPage({ engine, slug: 'a', brainDir: reader, sourceId: source, allowList: null }, { claim: 'Tulips come back.', kind: 'take', holder: 'self' });
    expect(read('a.md')).toContain('Old text.');
    expect(read('a.md')).toContain('Tulips come back.');
  }), 120_000);
});

test('a note whose filter never starts does not hold up the others', async () => {
  git(reader, 'pull', '-q'); notesFilter('no-such-program');
  writeFileSync(join(reader, '.git', 'info', 'attributes'), 'stuck.md filter=notes\n');
  for (const path of ['stuck.md', 'one.md', 'two.md']) put(reader, path, `${path} here.\n`);
  expect(() => commitPathsLocked(reader, ['stuck.md'], 'from gbrain', { lockWaitMs: 1000 })).toThrow(expect.objectContaining({ code: 'git_unavailable' }));
  appendFileSync(join(reader, '.git', 'brain-writethrough-pending.log'), `${new Date().toISOString()}\t"one.md"\n`);
  commitPathsLocked(reader, ['two.md'], 'from gbrain', { lockWaitMs: 1000 });
  expect(git(reader, 'show', '--format=', '--name-only', 'HEAD').split('\n').filter(Boolean).sort()).toEqual(['one.md', 'two.md']);
  put(reader, 'three.md', 'three.md here.\n');
  appendFileSync(join(reader, '.git', 'brain-writethrough-pending.log'), `${new Date().toISOString()}\t"three.md"\n`);
  await expect(allowed(() => commitAndPush({ repo: reader, cwd: reader, pending: true, message: 'what waited' }))).rejects.toThrow('stuck.md');
  expect(['one.md', 'two.md', 'three.md', 'stuck.md'].map(onRemote)).toEqual(['one.md here.\n', 'two.md here.\n', 'three.md here.\n', null]);
  expect(readPendingWriteThrough(reader).map(entry => entry.path)).toEqual(['stuck.md']);
}, 60_000);

for (const databaseUrl of engines.length > 1 ? [undefined, url] : [undefined]) {
  test(`${databaseUrl ? 'Postgres' : 'PGLite'}: a generated page that gbrain took back leaves no later edit of it to gbrain's next commit`, async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      await allowed(async () => {
        const source = 'taken-back-14140', slug = 'concepts/garden';
        notesFilter('cat'); hardened();
        await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [source, reader]);
        const save = (text: string) => engine.putPage(slug, { type: 'concept', title: 'Garden', compiled_truth: text, timeline: '', frontmatter: {} }, { sourceId: source });
        await save('Roses.');
        expect((await writeDerivedPageThrough(engine, slug, source)).written).toBe(true);
        const mine = `${read(`${slug}.md`)}DRAFT, not finished.\n`;
        notesFilter('no-such-program');
        await save('Tulip.');
        expect(await writeDerivedPageThrough(engine, slug, source, { expectedFileBytes: read(`${slug}.md`) })).toMatchObject({ written: false, error: expect.stringContaining('git_unavailable') });
        expect(read(`${slug}.md`)).toContain('Roses.');
        notesFilter('cat'); put(reader, `${slug}.md`, mine); put(reader, 'pond.md', 'Pond.\n');
        commitPathsLocked(reader, ['pond.md'], 'from gbrain', { lockWaitMs: 1000 });
        expect(git(reader, 'show', '--format=', '--name-only', 'HEAD').trim()).toBe('pond.md');
        expect(read(`${slug}.md`)).toBe(mine);
      });
    } finally { await disposePersistenceConsumer(engine); await close(); }
  }, 120_000);
}

const edits: Record<string, (engine: BrainEngine, source: string, slug: string) => Promise<unknown>> = {
  'a take': (engine, source, slug) => appendTakesToPageMdFirst({ engine, slug, brainDir: null, sourceId: source }, [{ claim: 'It stays.', kind: 'take', holder: 'world', weight: 0.7 }]),
  'a timeline entry': (engine, source, slug) => writeTimelineEntryThrough(engine, slug, source, { date: '2026-12-01', source: 'test', summary: 'It stayed.', detail: '' }),
  'lint --fix': (_engine, _source, slug) => runLintCore({ target: at(`${slug}.md`), fix: true }),
};
for (const databaseUrl of engines.length > 1 ? [undefined, url] : [undefined]) for (const [name, edit] of Object.entries(edits)) {
  test(`${databaseUrl ? 'Postgres' : 'PGLite'}: ${name} waits until the note that a stopped update wrote is whole`, async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      await allowed(async () => {
        const source = 'whole-14140';
        filterGone(); hardened();
        const cut = incoming['long.md']!.slice(0, 5_000), last = files['long.md']!.slice(-60);
        put(reader, 'long.md', cut); put(reader, 'aside.md', '# Aside\n\nA note of its own.\n');
        symlinkSync(reader, join(dir, 'linked'));
        await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [source, join(dir, 'linked')]);
        for (const slug of ['long', 'aside']) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'A note.', timeline: '', frontmatter: {} }, { sourceId: source });
        const said = await edit(engine, source, 'long').then(JSON.stringify, error => (error as Error).message);
        expect(said).toContain(name === 'a timeline entry' ? '"handled":false' : 'stopped part-way');
        expect([read('long.md'), readPendingWriteThrough(reader)]).toEqual([cut, []]);
        if (name !== 'lint --fix') { await edit(engine, source, 'aside'); expect(read('aside.md')).toMatch(/It stay/); }
        store('cat');
        await edit(engine, source, 'long');
        expect(read('long.md')).toContain(last);
        commitAndPush({ repo: reader, cwd: reader, pending: true, message: 'what waited' });
        expect(onRemote('long.md')).toContain(last);
      });
    } finally { await disposePersistenceConsumer(engine); await close(); }
  }, 120_000);
}

/** A merge of a person's own, all but its commit. */
const mergeOpen = () => {
  const main = git(reader, 'branch', '--show-current').trim();
  git(reader, 'checkout', '-qb', 'side'); put(reader, 'side.md', 'Side.\n'); git(reader, 'add', 'side.md'); git(reader, 'commit', '-qm', 'side');
  git(reader, 'checkout', '-q', main); git(reader, 'merge', '-q', '--no-ff', '--no-commit', 'side');
};
const waits: Record<string, [() => void, () => void]> = {
  'a merge is open': [mergeOpen, () => {}],
  'another program holds the index': [() => writeFileSync(join(reader, '.git', 'index.lock'), ''), () => rmSync(join(reader, '.git', 'index.lock'))],
};
for (const databaseUrl of engines.length > 1 ? [undefined, url] : [undefined]) for (const [why, [begin, end]] of Object.entries(waits)) for (const how of why === 'a merge is open' ? ['the next save', '--pending'] : ['the next save']) {
  test(`${databaseUrl ? 'Postgres' : 'PGLite'}: of a page saved while ${why}, ${how} commits what gbrain left and nothing else`, async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      await allowed(async () => {
        const source = 'left-14140';
        git(reader, 'pull', '-q'); hardened();
        await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [source, reader]);
        const save = async (slug: string, text: string) => {
          await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: text, timeline: '', frontmatter: {} }, { sourceId: source });
          expect((await writePageThrough(engine, slug, { sourceId: source })).written).toBe(true);
        };
        begin(); await save('plan', 'A plan.'); await save('kept', 'Kept.'); await save('open', 'Open.'); end();
        expect(readPendingWriteThrough(reader).map(entry => entry.path).sort()).toEqual(['kept.md', 'open.md', 'plan.md']);
        git(reader, 'add', 'plan.md'); git(reader, 'commit', '-qm', 'by a person');
        const plan = `${read('plan.md')}Not finished.\n`, open = `${read('open.md')}Not finished.\n`;
        put(reader, 'plan.md', plan); put(reader, 'open.md', open);
        if (how === 'the next save') { await save('pond', 'Pond.'); git(reader, 'push', '-q'); }
        else {
          const said = inChild(`const { commitAndPush } = await import(${JSON.stringify(join(MODULES, 'git/commit-push.ts'))}); commitAndPush({ repo: ${JSON.stringify(reader)}, cwd: ${JSON.stringify(reader)}, pending: true, message: 'what waited' });`).stderr;
          expect(said).toMatch(/Not committed and not pushed.*(plan\.md.*open\.md|open\.md.*plan\.md)/);
        }
        expect(pendingWriteThroughStillDirty(reader).map(entry => entry.path).sort()).toEqual(['open.md', 'plan.md']);
        expect([onRemote('plan.md'), onRemote('open.md'), onRemote('kept.md')]).toEqual([plan.replace('Not finished.\n', ''), null, expect.stringContaining('Kept.')]);
        expect([read('plan.md'), read('open.md')]).toEqual([plan, open]);
      });
    } finally { await disposePersistenceConsumer(engine); await close(); }
  }, 120_000);
}

for (const when of ['at once', 'when it waits already', 'when --pending commits it']) test(`a note that a hook of the person formats while it refuses the commit goes along with the next one, ${when}`, async () => {
  git(reader, 'pull', '-q');
  const lock = join(reader, '.git', 'index.lock');
  const save = (path: string) => { put(reader, path, `${path} here.\n`); commitPathsLocked(reader, [path], 'from gbrain', { lockWaitMs: 1000 }); };
  const pending = () => allowed(() => commitAndPush({ repo: reader, cwd: reader, pending: true, message: 'what waited' }));
  if (when !== 'at once') { writeFileSync(lock, ''); expect(() => save('plan.md')).toThrow(); rmSync(lock); }
  writeFileSync(join(reader, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ngit diff --cached --quiet -- plan.md || grep -q Formatted plan.md && exit 0\necho "Formatted." >> plan.md\nexit 1\n`, { mode: 0o755 });
  if (when === 'at once') expect(() => save('plan.md')).toThrow(expect.objectContaining({ code: 'git_hook_refused' }));
  else if (when === 'when it waits already') save('first.md');
  else await expect(pending()).rejects.toMatchObject({ code: 'git_hook_refused' });
  save('pond.md');
  expect(git(reader, 'show', 'HEAD:plan.md')).toBe('plan.md here.\nFormatted.');
}, 60_000);

test('a note that an older version listed twice is committed as it was saved last, and one edited since is not', async () => {
  git(reader, 'pull', '-q');
  put(reader, 'twice.md', 'Saved twice.\n'); put(reader, 'edited.md', 'Edited since.\n');
  const saved = Date.now() / 1000 - 600, line = (seconds: number, path: string) => `${new Date(seconds * 1000).toISOString()}\t"${path}"\n`;
  utimesSync(at('twice.md'), saved, saved); utimesSync(at('edited.md'), saved + 60, saved + 60);
  writeFileSync(join(reader, '.git', 'brain-writethrough-pending.log'), line(saved - 60, 'twice.md') + line(saved, 'twice.md') + line(saved, 'edited.md'));
  const save = (path: string) => { put(reader, path, `${path} here.\n`); commitPathsLocked(reader, [path], 'from gbrain', { lockWaitMs: 1000 }); return git(reader, 'show', '--format=', '--name-only', 'HEAD').split('\n').sort(); };
  notesFilter('no-such-program'); writeFileSync(join(reader, '.git', 'info', 'attributes'), 'twice.md filter=notes\n');
  expect(save('one.md')).toEqual(['one.md']);
  notesFilter('cat');
  expect(save('two.md')).toEqual(['twice.md', 'two.md']);
}, 60_000);

const unstorable: Record<string, () => void> = {
  'its line ends': () => { git(reader, 'config', 'core.autocrlf', 'input'); git(reader, 'config', 'core.safecrlf', 'true'); },
  ...(process.getuid?.() ? { 'one closed folder of Git': () => mkdirSync(join(reader, '.git', 'objects', git(reader, 'hash-object', 'stuck.md').slice(0, 2)), { mode: 0o555 }) } : {}),
};
for (const [why, begin] of Object.entries(unstorable)) test(`a note that Git refuses to store for ${why} does not hold up the others`, async () => {
  git(reader, 'pull', '-q');
  put(reader, 'stuck.md', why === 'its line ends' ? 'Stuck.\r\nHere.\r\n' : `Stuck ${Array.from({ length: 999 }, (_, i) => i).find(i => { put(reader, 'stuck.md', `Stuck ${i}\n`); return !existsSync(join(reader, '.git', 'objects', git(reader, 'hash-object', 'stuck.md').slice(0, 2))); })}\n`);
  begin();
  const save = (path: string) => { put(reader, path, `${path} here.\n`); commitPathsLocked(reader, [path], 'from gbrain', { lockWaitMs: 1000 }); };
  const pending = () => allowed(() => commitAndPush({ repo: reader, cwd: reader, pending: true, message: 'what waited' }));
  expect(() => commitPathsLocked(reader, ['stuck.md'], 'from gbrain', { lockWaitMs: 1000 })).toThrow(expect.objectContaining({ code: 'git_unavailable' }));
  writeFileSync(join(reader, '.git', 'index.lock'), ''); expect(() => save('one.md')).toThrow(); rmSync(join(reader, '.git', 'index.lock'));
  save('two.md');
  expect(git(reader, 'show', '--format=', '--name-only', 'HEAD').split('\n').filter(Boolean).sort()).toEqual(['one.md', 'two.md']);
  await expect(pending()).rejects.toMatchObject({ code: 'commit_paths_skipped', message: expect.stringContaining('stuck.md') });
  expect(['one.md', 'two.md', 'stuck.md'].map(onRemote)).toEqual(['one.md here.\n', 'two.md here.\n', null]);
  expect(readPendingWriteThrough(reader).map(entry => entry.path)).toEqual(['stuck.md']);
}, 60_000);
