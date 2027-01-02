/**
 * Protects: a shared checkout moves to its remote whenever every file in the way already holds the incoming content, and
 * when it stays behind, only the files that really differ are named, each with its next step; after 6 hours that becomes a
 * question for the user and a failed doctor check, after 12 hours any lag does. No local edit is ever changed or staged.
 * Fails when: an identical tracked edit stops the move, an identical file is named, a different one is overwritten, or a
 * checkout is behind for hours and only exit 0 says so.
 * Real seams: real git against local bare repositories, the real CLI, the real doctor check and the managed refresh.
 * Engines: PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { gitWriterEntry } from '../src/commands/doctor/checks/git-writer.ts';
import { buildChecks } from '../src/commands/doctor.ts';
import { PAGE_CHECK_NAMES } from '../src/core/doctor-categories.ts';
import { lastPushStatusOf, renderCommitPushHelper } from '../src/core/brain-repo-durability.ts';
import { lagBehind, lastFetched } from '../src/core/git/behind.ts';
import { fetchLevel, gitReader, reconcileCheckout } from '../src/core/git/reconcile.ts';
import { divergenceSafePull, pullRepo } from '../src/core/git-remote.ts';
import { moveOverEdits } from '../src/core/git/merge-edits.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { refreshWorktree } from '../src/core/persistence/worktree-refresh.ts';
import { pathologicalArms } from './pathological/harness.ts';
import { withProbeEngine } from './pathological/s-blockers-fixture.ts';
import { withEnv } from './helpers/with-env.ts';
import { page, withRefreshFixture } from './helpers/worktree-refresh-fixture.ts';

const REPO = resolve(import.meta.dir, '..'), HOUR = 3_600_000;
const base = mkdtempSync(join(tmpdir(), 'gbrain-catches-up-'));
const ENV = { GBRAIN_HOME: base, HOME: base, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'gitconfig'), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_JOB_CHILD_CLI: join(base, 'gbrain-child') };
beforeAll(() => writeFileSync(ENV.GBRAIN_JOB_CHILD_CLI, `#!/bin/sh\nexec '${process.execPath}' '${join(REPO, 'src/cli.ts')}' "$@"\n`, { mode: 0o700 }));
beforeAll(() => writeFileSync(ENV.GIT_CONFIG_GLOBAL, '[user]\n\tname = Alice Example\n\temail = alice@example.com\n[protocol "file"]\n\tallow = always\n'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26, env: { ...process.env, ...ENV } as NodeJS.ProcessEnv }).trimEnd();
const put = (root: string, path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8');

/** `here` is a clone at the base commit; `incoming` then commits `hoursAgo` hours ago on the remote. */
function checkout(files: Record<string, string>, incoming: (there: string) => void, hoursAgo = 0) {
  const dir = mkdtempSync(join(base, 'c-')), here = join(dir, 'here'), there = join(dir, 'there');
  git(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(dir, 'clone', '-q', 'origin.git', 'there'); git(there, 'checkout', '-q', '-B', 'main');
  for (const [path, text] of Object.entries(files)) put(there, path, text);
  git(there, 'add', '-A'); git(there, 'commit', '-qm', 'base'); git(there, 'push', '-qu', 'origin', 'main');
  git(dir, 'clone', '-q', 'origin.git', 'here');
  incoming(there); git(there, 'add', '-A');
  const at = new Date(Date.now() - hoursAgo * HOUR).toISOString();
  execFileSync('git', ['-C', there, 'commit', '-qm', 'incoming'], { env: { ...process.env, ...ENV, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } as NodeJS.ProcessEnv });
  git(there, 'push', '-q');
  return { dir, here, there, before: git(here, 'rev-parse', 'HEAD'), tip: git(there, 'rev-parse', 'HEAD'), head: () => git(here, 'rev-parse', 'HEAD'), status: () => git(here, 'status', '--porcelain') };
}
type Checkout = ReturnType<typeof checkout>;
const cli = (c: Checkout, ...args: string[]) => {
  const r = spawnSync(process.execPath, [join(REPO, 'src/cli.ts'), 'git', 'commit-push', '--path', c.here, ...args], { encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, ...ENV } as NodeJS.ProcessEnv });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const pull = (c: Checkout) => JSON.parse(cli(c, '--pull', '--json').out);
const LINES = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
const text = (changes: Record<number, string> = {}) => `${LINES.map((line, i) => changes[i + 1] ?? line).join('\n')}\n`;

describe('files that already hold the incoming content never keep a checkout behind', () => {
  test('an identical edit of a tracked file, staged or not, and an identical untracked file: the checkout moves and no file is rewritten', () => {
    const c = checkout({ 'a.md': 'old\n', 'b.md': 'old\n', 'mine.md': 'old\n' }, there => { for (const p of ['a.md', 'b.md', 'new/c.md']) put(there, p, 'new\n'); });
    for (const p of ['a.md', 'b.md', 'new/c.md']) put(c.here, p, 'new\n');
    git(c.here, 'add', 'b.md');
    put(c.here, 'mine.md', 'my own edit\n'); put(c.here, 'draft.md', 'draft\n');
    const inodes = () => ['a.md', 'b.md', 'new/c.md'].map(p => statSync(join(c.here, p)).ino), before = inodes();
    expect(cli(c, '--pull').code).toBe(0);
    expect({ head: c.head(), status: c.status(), mine: read(c.here, 'mine.md'), inodes: inodes() }).toEqual({ head: c.tip, status: ' M mine.md\n?? draft.md', mine: 'my own edit\n', inodes: before });
  }, 60_000);

  test('the pull behind gbrain sync does the same', async () => {
    const c = checkout({ 'a.md': 'old\n' }, there => put(there, 'a.md', 'new\n'));
    put(c.here, 'a.md', 'new\n');
    await withEnv(ENV, () => pullRepo(c.here));
    expect({ head: c.head(), status: c.status() }).toEqual({ head: c.tip, status: '' });
  }, 60_000);

  test('a file that came in with a new executable bit gets the bit; a bit changed here stays changed', () => {
    const c = checkout({ 'run.sh': 'old\n', 'own.sh': 'old\n' }, there => { put(there, 'run.sh', 'new\n'); chmodSync(join(there, 'run.sh'), 0o755); put(there, 'own.sh', 'new\n'); });
    put(c.here, 'run.sh', 'new\n'); put(c.here, 'own.sh', 'new\n'); chmodSync(join(c.here, 'own.sh'), 0o755);
    expect(cli(c, '--pull').code).toBe(0);
    expect({ head: c.head(), run: !!(statSync(join(c.here, 'run.sh')).mode & 0o100), status: c.status() }).toEqual({ head: c.tip, run: true, status: ' M own.sh' });
  }, 60_000);

  test('one file that differs stops the move; only that one is named, and the index is as it was, flags included', () => {
    const c = checkout({ 'same.md': 'old\n', 'flag.md': 'old\n', 'state.md': text() }, there => { put(there, 'same.md', 'new\n'); put(there, 'flag.md', 'new\n'); put(there, 'state.md', text({ 2: 'theirs' })); put(there, 'new.md', 'new\n'); });
    put(c.here, 'same.md', 'new\n'); put(c.here, 'new.md', 'new\n'); put(c.here, 'state.md', text({ 11: 'mine' }));
    git(c.here, 'update-index', '--assume-unchanged', 'flag.md'); put(c.here, 'flag.md', 'new\n');
    const index = () => git(c.here, 'ls-files', '-v', '-s'), before = index();
    const r = pull(c);
    expect({ status: r.status, files: r.blocked_files, kinds: r.blocking.map((b: { path: string; kind: string }) => [b.path, b.kind]) }).toEqual({ status: 'lagging', files: { local_only: [], edited: ['state.md'] }, kinds: [['state.md', 'merges']] });
    expect({ index: index(), head: c.head(), state: read(c.here, 'state.md') }).toEqual({ index: before, head: c.before, state: text({ 11: 'mine' }) });
  }, 60_000);

  test('something else staged for a file is a local edit, even when the file on disk holds the incoming content', () => {
    const c = checkout({ 'a.md': 'old\n' }, there => put(there, 'a.md', 'new\n'));
    put(c.here, 'a.md', 'staged only\n'); git(c.here, 'add', 'a.md'); put(c.here, 'a.md', 'new\n');
    expect(pull(c).blocked_files).toEqual({ local_only: [], edited: ['a.md'] });
    expect({ head: c.head(), staged: git(c.here, 'show', ':a.md') }).toEqual({ head: c.before, staged: 'staged only' });
  }, 60_000);

  for (const [name, replace] of [
    ['a link', (there: string) => { git(there, 'mv', 'notes', 'archive'); symlinkSync('archive', join(there, 'notes')); }],
    ['a file', (there: string) => { git(there, 'rm', '-rq', 'notes'); put(there, 'notes', 'one file now\n'); }],
  ] as const) {
    test(`what is staged in a folder that the remote replaced with ${name} stops the move, and the printed steps keep it`, async () => {
      const files = { 'notes/a.md': text(), 'x.md': 'x\n' }, kinds = (r: { blocking: Array<{ path: string; kind: string }> }) => r.blocking.map(b => `${b.path} ${b.kind}`);
      const c = checkout(files, replace);
      put(c.here, 'notes/new.md', 'my own words\n'); put(c.here, 'notes/a.md', text({ 11: 'mine' })); git(c.here, 'add', '-A');
      const kept = () => ({ head: c.head(), changes: c.status(), new: read(c.here, 'notes/new.md'), a: read(c.here, 'notes/a.md') });
      const as = { head: c.before, changes: 'M  notes/a.md\nA  notes/new.md', new: 'my own words\n', a: text({ 11: 'mine' }) };
      const r = pull(c);
      expect({ status: r.status, kinds: kinds(r), ...kept() }).toEqual({ status: 'lagging', kinds: ['notes/a.md removed_upstream', 'notes/new.md added'], ...as });
      await withEnv(ENV, async () => {
        const refused = await pullRepo(c.here).then(() => null, e => e as Error);
        expect(refused?.message).toContain('notes/new.md');
        expect({ kinds: kinds(lagBehind(c.here, '@{u}') as never), ...kept() }).toEqual({ kinds: ['notes/a.md removed_upstream', 'notes/new.md added'], ...as });
      });
      git(c.here, 'mv', 'notes/new.md', 'new.md'); git(c.here, 'restore', '--source=HEAD', '--staged', '--worktree', '--', 'notes/a.md');
      expect(pull(c).status).toBe('advanced');
      expect({ head: c.head(), status: c.status(), new: read(c.here, 'new.md') }).toEqual({ head: c.tip, status: 'A  new.md', new: 'my own words\n' });
    }, 60_000);
  }

  test('the same in a clone that has no commit yet', async () => {
    const c = checkout({ 'notes': 'a file\n' }, there => put(there, 'x.md', 'x\n'));
    rmSync(c.here, { recursive: true }); git(c.dir, 'init', '-q', '-b', 'main', 'here'); git(c.here, 'remote', 'add', 'origin', join(c.dir, 'origin.git')); git(c.here, 'fetch', '-q'); git(c.here, 'config', 'branch.main.remote', 'origin'); git(c.here, 'config', 'branch.main.merge', 'refs/heads/main');
    put(c.here, 'notes/new.md', 'my own words\n'); git(c.here, 'add', '-A');
    const refused = await withEnv(ENV, () => pullRepo(c.here)).then(() => null, e => e as Error);
    expect({ named: refused?.message.includes('notes/new.md'), status: c.status(), text: read(c.here, 'notes/new.md') }).toEqual({ named: true, status: 'A  notes/new.md', text: 'my own words\n' });
    git(c.here, 'mv', 'notes/new.md', 'new.md');
    await withEnv(ENV, () => pullRepo(c.here));
    expect({ head: c.head(), status: c.status() }).toEqual({ head: c.tip, status: 'A  new.md' });
  }, 60_000);

  test('a folder with nothing of its own in it is not in the way of a link that takes its place', () => {
    const c = checkout({ 'notes/a.md': 'old\n' }, there => { git(there, 'mv', 'notes', 'archive'); symlinkSync('archive', join(there, 'notes')); });
    put(c.here, '.git/info/exclude', '*.own\n'); git(c.here, 'fetch', '-q');
    expect(lagBehind(c.here, '@{u}')?.blocking).toBeUndefined();
    put(c.here, 'notes/mine.own', 'mine\n');
    expect(lagBehind(c.here, '@{u}')?.blocking?.map(b => `${b.path} ${b.kind}`)).toEqual(['notes untracked']);
    expect(pull(c)).toMatchObject({ status: 'lagging', blocked_files: { local_only: ['notes'] } });
    rmSync(join(c.here, 'notes/mine.own'));
    expect(pull(c).status).toBe('advanced');
  }, 60_000);

  test('the helper script without gbrain keeps what is staged in a folder that the remote replaced', () => {
    const c = checkout({ 'notes/a.md': 'old\n' }, there => { git(there, 'mv', 'notes', 'archive'); symlinkSync('archive', join(there, 'notes')); }), script = join(c.dir, 'helper.sh');
    writeFileSync(script, renderCommitPushHelper()); chmodSync(script, 0o755);
    put(c.here, 'notes/new.md', 'my own words\n'); git(c.here, 'add', '-A');
    const run = () => spawnSync('bash', [script, '--pull'], { cwd: c.here, encoding: 'utf8', env: { ...process.env, ...ENV, PATH: '/usr/bin:/bin' } as NodeJS.ProcessEnv });
    const r = run();
    expect({ code: r.status, named: r.stderr.includes('  notes/new.md\n'), head: c.head(), text: read(c.here, 'notes/new.md') }).toEqual({ code: 1, named: true, head: c.before, text: 'my own words\n' });
    git(c.here, 'mv', 'notes/new.md', 'new.md');
    expect({ code: run().status, head: c.head(), text: read(c.here, 'new.md') }).toEqual({ code: 0, head: c.tip, text: 'my own words\n' });
  }, 60_000);

  test('a staged file whose place the remote and this machine gave to a folder keeps its staged version', () => {
    for (const files of [{ 'foo': 'old\n' }, { 'x.md': 'x\n' }] as Array<Record<string, string>>) {
      const c = checkout(files, there => { rmSync(join(there, 'foo'), { force: true }); put(there, 'foo/a.md', 'new\n'); });
      put(c.here, 'foo', 'staged only\n'); git(c.here, 'add', 'foo'); rmSync(join(c.here, 'foo')); put(c.here, 'foo/a.md', 'new\n');
      const r = pull(c);
      expect({ status: r.status, kinds: r.blocking.map((b: { path: string; kind: string }) => `${b.path} ${b.kind}`), head: c.head(), staged: git(c.here, 'show', ':foo'), disk: read(c.here, 'foo/a.md') })
        .toEqual({ status: 'lagging', kinds: ['foo staged'], head: c.before, staged: 'staged only', disk: 'new\n' });
    }
  }, 60_000);

  test('the marks that hide a file from git status (assume-unchanged, skip-worktree) are still there after the move', () => {
    const c = checkout({ 'assumed.md': 'old\n', 'skipped.md': 'old\n' }, there => { put(there, 'assumed.md', 'new\n'); put(there, 'skipped.md', 'new\n'); });
    git(c.here, 'update-index', '--assume-unchanged', 'assumed.md'); git(c.here, 'update-index', '--skip-worktree', 'skipped.md');
    put(c.here, 'assumed.md', 'new\n'); put(c.here, 'skipped.md', 'new\n');
    expect(pull(c).status).toBe('advanced');
    expect({ head: c.head(), marks: git(c.here, 'ls-files', '-v'), files: [read(c.here, 'assumed.md'), read(c.here, 'skipped.md')] }).toEqual({ head: c.tip, marks: 'h assumed.md\nS skipped.md', files: ['new\n', 'new\n'] });
  }, 60_000);

  test('in a sparse checkout, a file outside the chosen folders that only git\'s filters make equal is kept, byte for byte', () => {
    const c = checkout({ '.gitattributes': '*.md text eol=lf\n', 'in/a.md': 'a\n', 'out/b.md': 'old\n' }, there => put(there, 'out/b.md', 'new\n'));
    git(c.here, 'sparse-checkout', 'set', 'in');
    put(c.here, 'out/b.md', 'new\r\n');
    const r = pull(c);
    expect({ status: r.status, head: c.head(), file: read(c.here, 'out/b.md') }).toEqual({ status: 'lagging', head: c.before, file: 'new\r\n' });
  }, 60_000);

  test('a line that the user\'s own Git filter leaves out of commits is never lost: the file counts as different, and is named', () => {
    for (const path of ['note.md', 'new.md']) {
      const c = checkout({ '.gitattributes': '*.md filter=drafts\n', 'note.md': 'old\n' }, there => put(there, path, 'new\n'));
      git(c.here, 'config', 'filter.drafts.clean', "sed '/^%%/d'");
      put(c.here, path, 'new\n%% only here\n');
      const pulls = [pull(c)];
      put(c.there, path, 'newer\n'); git(c.there, 'commit', '-qam', 'again'); git(c.there, 'push', '-q');
      pulls.push(pull(c));
      expect({ statuses: pulls.map(r => r.status), named: pulls[1]!.blocking.map((b: { path: string }) => b.path), file: read(c.here, path) }).toEqual({ statuses: ['lagging', 'lagging'], named: [path], file: 'new\n%% only here\n' });
      put(c.here, path, 'newer\n');
      expect({ status: pull(c).status, head: c.head() }).toEqual({ status: 'advanced', head: git(c.there, 'rev-parse', 'HEAD') });
    }
  }, 90_000);

  test('a file whose Git filter works both ways moves once it holds the incoming text, and a name that starts with a double quote holds nothing back', () => {
    for (const path of ['diary.md', 'new.md', '"Yes" - a plan.txt']) {
      const c = checkout({ '.gitattributes': '*.md filter=secret\n', 'diary.md': 'b2xkCg==\n' }, there => put(there, path, path.endsWith('.txt') ? 'new\n' : 'bmV3Cg==\n'));
      git(c.here, 'config', 'filter.secret.clean', 'base64'); git(c.here, 'config', 'filter.secret.smudge', 'base64 -d');
      rmSync(join(c.here, 'diary.md')); git(c.here, 'checkout', '-q', '--', 'diary.md');
      put(c.here, path, 'other\n'); expect(pull(c).status).toBe('lagging');
      put(c.here, path, 'new\n');
      expect({ path, status: pull(c).status, left: c.status(), file: read(c.here, path) }).toEqual({ path, status: 'advanced', left: '', file: 'new\n' });
    }
  }, 90_000);

  test('how often git is asked does not grow with the number of such files', async () => {
    const calls: unknown[][] = [];
    for (const count of [250, 1_000]) {
      const names = ['mine.md', ...Array.from({ length: count }, (_, i) => `notes/page-${i}.md`)], fill = (root: string) => names.forEach(p => put(root, p, 'new\n'));
      const c = checkout(Object.fromEntries(names.map(p => [p, 'old\n'])), fill), bin = join(c.dir, 'bin'); fill(c.here);
      put(bin, 'git', `#!/bin/sh\ncase " $* " in *" ls-files "*) echo >> '${c.dir}/calls';; esac\nexec '${Bun.which('git')}' "$@"\n`); chmodSync(join(bin, 'git'), 0o755);
      for (const mine of ['mine\n', 'new\n']) await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => { put(c.here, 'mine.md', mine); put(c.dir, 'calls', ''); calls.push([pull(c).status, read(c.dir, 'calls').length]); });
    }
    expect(calls.map(c => c[0])).toEqual(['lagging', 'advanced', 'lagging', 'advanced']);
    expect(calls.slice(2)).toEqual(calls.slice(0, 2));
  }, 120_000);

  test('beside another writer: the move waits for the commit lock and then goes through', async () => {
    const c = checkout({ 'a.md': 'old\n' }, there => put(there, 'a.md', 'new\n'));
    put(c.here, 'a.md', 'new\n');
    const lock = join(c.here, '.git', 'brain-commit.lock'); writeFileSync(lock, '');
    const holder = spawn('flock', ['-o', lock, 'sleep', '2'], { stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 300));
    const start = Date.now(), r = cli(c, '--pull');
    holder.kill('SIGKILL');
    expect({ code: r.code, waited: Date.now() - start > 1000, head: c.head() }).toEqual({ code: 0, waited: true, head: c.tip });
  }, 60_000);
});

const KINDS_FILES = { 'merges.md': text(), 'conflict.md': text(), 'gone-there.md': text(), 'gone-here.md': text() };
function everyKind(hoursAgo = 0) {
  const c = checkout(KINDS_FILES, there => {
    put(there, 'merges.md', text({ 2: 'theirs' })); put(there, 'conflict.md', text({ 2: 'theirs' })); rmSync(join(there, 'gone-there.md')); put(there, 'gone-here.md', text({ 2: 'theirs' })); put(there, 'note.md', 'theirs\n');
  }, hoursAgo);
  put(c.here, 'merges.md', text({ 11: 'mine' })); put(c.here, 'conflict.md', text({ 2: 'mine' })); put(c.here, 'gone-there.md', text({ 2: 'mine' })); git(c.here, 'rm', '-q', 'gone-here.md'); put(c.here, 'note.md', 'mine\n');
  return c;
}

describe('a checkout that stays behind says why', () => {
  test('each file in the way has its kind and its own next step, in JSON and for people; nothing on disk, in the index or in the object store changes', () => {
    const c = everyKind();
    const objects = () => readdirSync(join(c.here, '.git/objects'), { recursive: true }).length;
    git(c.here, 'fetch', '-q');
    const before = { status: c.status(), head: c.head(), objects: objects() };
    const r = pull(c);
    expect(Object.fromEntries(r.blocking.map((b: { path: string; kind: string }) => [b.path, b.kind]))).toEqual({ 'merges.md': 'merges', 'conflict.md': 'conflicts', 'gone-there.md': 'removed_upstream', 'gone-here.md': 'removed_here', 'note.md': 'untracked' });
    expect(r.blocked_files).toEqual({ local_only: ['note.md'], edited: expect.arrayContaining(['merges.md', 'conflict.md', 'gone-there.md', 'gone-here.md']) });
    expect({ status: c.status(), head: c.head(), objects: objects() }).toEqual(before);
    const { err } = cli(c, '--pull');
    expect(err).toContain(`1 file has local edits that merge with the incoming version: merges.md. Nothing to do: gbrain merges it by itself`);
    expect(err).toContain(`To have it now, commit it (gbrain git commit-push --path ${c.here} -m 'Local edits' -- merges.md).`);
    expect(err).toContain('1 file was changed here and on the remote in the same place: conflict.md.');
    expect(err).toContain('1 file was deleted here and changed on the remote: gone-here.md.');
    expect(err).toContain('Move or rename note.md, or delete it');
    expect(err).not.toContain('checkout_behind');
  }, 90_000);

  test('no step takes more than it says: names with wildcards, a folder in place of a file, and a second version that is only staged', () => {
    const c = checkout({ 'a?.md': text(), 'a1.md': text(), 'page': text(), 'dir/x.md': text(), 'twice.md': text() }, there => { for (const p of ['a?.md', 'page', 'dir/x.md', 'twice.md']) put(there, p, text({ 2: 'theirs' })); });
    put(c.here, 'a?.md', text({ 2: 'mine' })); put(c.here, 'a1.md', text({ 2: 'keep' }));
    rmSync(join(c.here, 'page')); put(c.here, 'page/only-here.md', 'keep\n');
    rmSync(join(c.here, 'dir'), { recursive: true }); put(c.here, 'dir', 'keep\n');
    put(c.here, 'twice.md', text({ 11: 'staged' })); git(c.here, 'add', 'twice.md'); put(c.here, 'twice.md', text());
    const next = Object.fromEntries(pull(c).blocking.map((b: { path: string; kind: string; next: string }) => [b.path, b]));
    expect(Object.fromEntries(Object.values(next).map((b: any) => [b.path, b.kind]))).toEqual({ 'a?.md': 'conflicts', page: 'untracked', dir: 'untracked', 'twice.md': 'staged' });
    for (const p of ['page', 'dir']) expect(next[p].next).toStartWith(`Move or rename ${p}`);
    expect(next['twice.md'].next).toContain('drops the staged one');
    expect(next['twice.md'].next).not.toContain('restore');
    const discard = /\((git -C [^)]*restore .*)\)\.$/.exec(next['a?.md'].next)![1]!;
    execFileSync('bash', ['-c', discard]);
    expect({ thrown: read(c.here, 'a?.md'), other: read(c.here, 'a1.md') }).toEqual({ thrown: text(), other: text({ 2: 'keep' }) });
  }, 60_000);

  test('a step never takes the only copy of something: a note in no commit, a staged version, a line that a filter leaves out', () => {
    const c = checkout({ '.gitattributes': 'draft.md filter=drafts\n', ' twice.md': text(), 'draft.md': text() }, there => { for (const p of [' twice.md', 'draft.md', 'new.md', 'other.md']) put(there, p, text({ 2: 'theirs' })); }, 7);
    git(c.here, 'config', 'filter.drafts.clean', "sed '/^%%/d'");
    put(c.here, 'new.md', 'mine\n'); put(c.here, 'other.md', 'mine too\n'); put(c.here, ' twice.md', text({ 11: 'staged' })); git(c.here, 'add', 'new.md', 'other.md', ' twice.md'); put(c.here, ' twice.md', text());
    put(c.here, 'draft.md', `${text({ 11: 'mine' })}%% only here\n`);
    const r = pull(c), at = Object.fromEntries(r.blocking.map((b: { path: string }) => [b.path, b]));
    expect(Object.fromEntries(Object.values(at).map((b: any) => [b.path, b.kind]))).toEqual({ 'draft.md': 'filtered', 'new.md': 'added', 'other.md': 'added', ' twice.md': 'staged' });
    expect(at['draft.md'].next).toStartWith('Copy it somewhere else first');
    for (const p of ['new.md', ' twice.md']) expect(at[p].next).not.toContain('restore');
    expect(r.notices[0].fix.argv).toEqual(['git', '-C', c.here, 'status', '--short']);
    expect(r.notices[0].user_message).toContain('leaves out of commits');
    expect(r.notices[0].user_message).toContain('keep both by giving the one here another name');
    const run = (next: string, step: RegExp) => execFileSync('bash', ['-c', step.exec(next)![1]!], { env: { ...process.env, ...ENV } as NodeJS.ProcessEnv });
    run(at[' twice.md'].next, /\((git -C [^)]*checkout-index [^)]*)\)/);
    expect(read(`${c.here}-staged`, ' twice.md')).toBe(text({ 11: 'staged' }));
    run(at['new.md'].next.replace('NEW-NAME', 'mine.md'), /\((git -C [^)]* mv [^)]*)\)/);
    expect([read(c.here, 'mine.md'), existsSync(join(c.here, 'new.md'))]).toEqual(['mine\n', false]);
  }, 60_000);

  test('the step for a file changed on both sides keeps the version on this machine', () => {
    const c = everyKind();
    expect(pull(c).blocking.find((b: { path: string }) => b.path === 'conflict.md').next).toContain('gbrain then stops and prints a command; in it, put "ours"');
    expect(cli(c, '-m', 'Local edits', '--', 'conflict.md')).toMatchObject({ code: 1, err: expect.stringContaining('--resolve') });
    cli(c, '--push-only', '--expect-remote', c.tip, '--resolve', 'conflict.md=ours');
    expect([read(c.here, 'conflict.md'), git(c.here, 'show', 'origin/main:conflict.md')]).toEqual([text({ 2: 'mine' }), text({ 2: 'mine' }).trimEnd()]);
  }, 90_000);

  test('only what the remote changed is in the way: a note committed here and edited since is not, and a signed commit is a commit', () => {
    const c = checkout({ 'plan.md': 'old\n' }, there => put(there, 'plan.md', 'new\n'), 7);
    put(c.here, 'mine.md', 'yesterday\n'); git(c.here, 'add', 'mine.md'); git(c.here, 'commit', '-qm', 'mine'); put(c.here, 'mine.md', 'today\n');
    git(c.here, 'fetch', '-q'); git(c.here, 'config', 'log.showSignature', 'true');
    const lag = lagBehind(c.here, '@{u}')!;
    expect([lag.behind.commits, lag.blocking]).toEqual([1, undefined]);
    expect([pull(c).status, read(c.here, 'mine.md'), read(c.here, 'plan.md')]).toEqual(['advanced', 'today\n', 'new\n']);
  }, 60_000);

  test('without a usable temp folder the file in the way is still named, and is to be copied first', async () => {
    const c = checkout({ 'draft.md': text() }, there => put(there, 'draft.md', text({ 2: 'theirs' })), 7);
    put(c.here, 'draft.md', text({ 11: 'mine' })); git(c.here, 'fetch', '-q');
    expect(await withEnv({ ...ENV, TMPDIR: join(c.dir, 'gone') }, async () => lagBehind(c.here, 'origin/main'))).toMatchObject({ blocking: [{ path: 'draft.md', kind: 'edited', next: expect.stringMatching(/^Copy it somewhere else first/) }], notices: [{ code: 'checkout_behind' }] });
  }, 60_000);

  test('looking at a partial clone downloads nothing', async () => {
    const c = checkout({ 'note.md': text(), 'photos/1.txt': 'one\n' }, there => put(there, 'note.md', text({ 2: 'theirs' })), 7), part = join(c.dir, 'part');
    git(join(c.dir, 'origin.git'), 'config', 'uploadpack.allowFilter', 'true'); git(join(c.dir, 'origin.git'), 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(c.dir, 'clone', '-q', '--filter=blob:none', '--sparse', `file://${c.dir}/origin.git`, 'part'); git(part, 'reset', '-q', '--hard', c.before);
    put(part, 'note.md', text({ 11: 'mine' }));
    expect(git(part, 'rev-list', '--objects', '--all', '--missing=print')).toMatch(/^\?/m);
    const asked = join(c.dir, 'asked'); put(c.dir, 'serve', `#!/bin/sh\necho x >> '${asked}'\nexec git-upload-pack "$@"\n`); chmodSync(join(c.dir, 'serve'), 0o755);
    git(part, 'config', 'remote.origin.uploadpack', join(c.dir, 'serve'));
    expect((await withEnv(ENV, async () => lagBehind(part, '@{u}')))!.blocking!.map(b => b.path)).toEqual(['note.md']);
    expect(existsSync(asked)).toBe(false);
    git(part, 'fetch', '-q'); expect(existsSync(asked)).toBe(true);
  }, 60_000);

  test('the age counts from when this checkout was last level, not from an older commit date', async () => {
    const c = checkout({ 'a.md': text() }, there => put(there, 'a.md', text({ 2: 'theirs' })), 1);
    put(c.here, 'b.md', 'mine\n'); expect(pull(c).status).toBe('advanced'); expect(pull(c).status).toBe('up_to_date');
    put(c.there, 'a.md', text({ 2: 'newer' })); const at = new Date(Date.now() - 72 * HOUR).toISOString();
    execFileSync('git', ['-C', c.there, 'commit', '-qam', 'written days ago'], { env: { ...process.env, ...ENV, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } as NodeJS.ProcessEnv }); git(c.there, 'push', '-q');
    put(c.here, 'a.md', text({ 2: 'mine' }));
    const r = pull(c);
    expect({ status: r.status, since: Date.now() - Date.parse(r.behind.since) > 71 * HOUR, missing: Date.now() - Date.parse(r.behind.missing_since) < HOUR, notices: r.notices }).toEqual({ status: 'lagging', since: true, missing: true, notices: undefined });
    const level = join(c.here, '.git/brain-level/refs/heads/main'), before = new Date(Date.now() - 13 * HOUR); utimesSync(level, before, before);
    expect(pull(c).notices[0].user_message).toContain('for 13 hours');
  }, 60_000);

  test('a visit to another branch that is level does not make this one look level or freshly read', async () => {
    const c = checkout({ 'a.md': text() }, there => { git(there, 'push', '-q', 'origin', 'HEAD:draft'); put(there, 'a.md', text({ 2: 'theirs' })); }, 13), long = new Date(Date.now() - 13 * HOUR);
    put(c.here, 'a.md', text({ 2: 'mine' }));
    expect(pull(c).notices[0].user_message).toContain('for 13 hours');
    git(c.here, 'fetch', '-q'); git(c.here, 'branch', '-q', 'draft', 'origin/draft'); git(c.here, 'branch', '-q', 'second', 'origin/main');
    for (const name of ['FETCH_HEAD', 'brain-fetched/refs/remotes/origin/main', 'logs/refs/remotes/origin/main', 'logs/refs/remotes/origin/HEAD']) if (existsSync(join(c.here, '.git', name))) utimesSync(join(c.here, '.git', name), long, long);
    git(c.here, 'switch', '-q', 'draft'); expect(pull(c).status).toBe('up_to_date'); git(c.here, 'switch', '-q', 'main');
    expect((await withEnv(ENV, async () => lastFetched(c.here)))!.getTime()).toBeLessThan(Date.now() - 12 * HOUR);
    expect(pull(c)).toMatchObject({ status: 'lagging', notices: [{ user_message: expect.stringContaining('for 13 hours') }] });
    git(c.here, 'stash', '-q'); git(c.here, 'switch', '-q', 'second'); pull(c); expect(git(c.here, 'rev-list', '--count', 'HEAD..@{u}')).toBe('0'); git(c.here, 'switch', '-q', 'main'); git(c.here, 'stash', 'pop', '-q');
    expect(pull(c)).toMatchObject({ status: 'lagging', notices: [{ user_message: expect.stringContaining('for 13 hours') }] });
  }, 60_000);

  test('a fetch that failed is not the last time the remote was read', async () => {
    const c = checkout({ 'a.md': 'old\n' }, there => put(there, 'a.md', 'new\n')), long = new Date(Date.now() - 72 * HOUR);
    git(c.here, 'fetch', '-q');
    for (const name of ['FETCH_HEAD', 'logs/refs/remotes/origin/main', 'logs/refs/remotes/origin/HEAD']) utimesSync(join(c.here, '.git', name), long, long);
    renameSync(join(c.dir, 'origin.git'), join(c.dir, 'away.git'));
    await withEnv(ENV, () => expect(fetchLevel(c.here, gitReader(c.here))).rejects.toThrow());
    expect(lastFetched(c.here)!.getTime()).toBeLessThan(Date.now() - 71 * HOUR);
  }, 60_000);

  test('the step given for a file that merges lets the checkout catch up, with both edits kept', () => {
    const c = checkout({ 'state.md': text() }, there => put(there, 'state.md', text({ 2: 'theirs' })));
    put(c.here, 'state.md', text({ 11: 'mine' }));
    expect(pull(c).blocking[0].next).toContain(`gbrain git commit-push --path ${c.here} -m 'Local edits' -- state.md`);
    const done = cli(c, '-m', 'Local edits', '--', 'state.md');
    expect({ code: done.code, state: read(c.here, 'state.md'), status: c.status(), behind: git(c.here, 'rev-list', '--count', 'HEAD..@{u}') }).toEqual({ code: 0, state: text({ 2: 'theirs', 11: 'mine' }), status: '', behind: '0' });
  }, 60_000);

  test('the result codes are the ones scripts know; the question for the user comes after 6 hours and gets stronger after 12', () => {
    const said = (hours: number) => {
      const c = checkout({ 'state.md': text() }, there => put(there, 'state.md', text({ 2: 'theirs' })), hours);
      put(c.here, 'state.md', text({ 2: 'mine' }));
      const r = cli(c, '--pull'), doc = pull(c);
      expect({ code: r.code, state: read(c.here, 'state.md') }).toEqual({ code: 0, state: text({ 2: 'mine' }) });
      return { err: r.err, notices: doc.notices as Array<{ code: string; kind: string; user_message: string; fix: { ask_user: boolean } }> | undefined };
    };
    expect(said(5)).toMatchObject({ notices: undefined, err: expect.not.stringContaining('checkout_behind') });
    const six = said(7);
    expect(six.notices).toEqual([expect.objectContaining({ code: 'checkout_behind', kind: 'ask', fix: expect.objectContaining({ ask_user: true }) })]);
    expect(six.err).toContain('[gbrain notice checkout_behind kind=ask]');
    expect(six.notices![0]!.user_message).toContain('has been missing changes from its remote for 7 hours.');
    const late = said(13);
    expect(late.notices![0]!.user_message).toContain('is out of date: it has been missing changes from its remote for 13 hours, and everything that reads it sees old versions.');
    expect(late.notices![0]!.user_message).toContain('state.md');
  }, 120_000);

  test('an unattended pull that skips a checkout with local edits still says what is in the way, with the same exit code', () => {
    const c = everyKind(13);
    git(c.here, 'fetch', '-q');
    const r = cli(c, '--pull', '--require-clean', '--json'), doc = JSON.parse(r.out);
    expect({ code: r.code, status: doc.status, behind: doc.behind.commits, files: doc.blocking.map((b: { path: string }) => b.path).sort(), blocked: doc.blocked_files, notice: doc.notices?.[0]?.code })
      .toEqual({ code: 0, status: 'skipped_dirty', behind: 1, files: ['conflict.md', 'gone-here.md', 'gone-there.md', 'merges.md', 'note.md'], blocked: undefined, notice: 'checkout_behind' });
  }, 60_000);
});

/** Local edits in `files` beside incoming ones in the same files, all saved ten minutes ago. */
function editedHere(hoursAgo: number, files: string[] = ['a.md'], more: (here: string) => void = () => {}) {
  const c = checkout({ ...Object.fromEntries(files.map(p => [p, text()])), 'conflict.md': text() }, there => { for (const p of [...files, 'conflict.md']) put(there, p, text({ 2: 'theirs' })); }, hoursAgo);
  for (const p of files) put(c.here, p, text({ 11: 'mine' }));
  more(c.here);
  const then = new Date(Date.now() - 600_000);
  for (const p of [...files, 'conflict.md']) utimesSync(join(c.here, p), then, then);
  return c;
}
const BOTH = text({ 2: 'theirs', 11: 'mine' }), MINE = text({ 11: 'mine' });
/** Everything a run that changes nothing leaves as it was. */
const state = (c: Checkout, ...files: string[]) => ({ head: c.head(), status: c.status(), index: git(c.here, 'ls-files', '-s', '-v'), files: files.map(p => read(c.here, p)), refs: git(c.here, 'for-each-ref', 'refs/gbrain') });

describe('local edits that merge no longer keep a checkout behind', () => {
  test('each edit ends up on top of the new version, still not committed, a staged one still staged; every file is named and its old version can be read back', () => {
    const c = editedHere(2, ['a.md', 'deep/b c.md', 'ünï.md'], here => git(here, 'add', 'deep/b c.md'));
    const r = cli(c, '--pull', '--json'), doc = JSON.parse(r.out);
    expect({ code: r.code, status: doc.status, head: c.head(), dirty: git(c.here, '-c', 'core.quotePath=false', 'status', '--porcelain').split('\n') }).toEqual({ code: 0, status: 'advanced', head: c.tip, dirty: [' M a.md', 'M  "deep/b c.md"', ' M ünï.md'] });
    for (const p of ['a.md', 'deep/b c.md', 'ünï.md']) expect([read(c.here, p), git(c.here, 'show', `${doc.merged_edits.backup}:${p}`)]).toEqual([BOTH, MINE.trimEnd()]);
    expect(doc.merged_edits.files.sort()).toEqual(['a.md', 'deep/b c.md', 'ünï.md']);
    expect(git(c.here, 'ls-remote', 'origin')).not.toContain('gbrain/backup');
    expect(cli(editedHere(2), '--pull').err).toContain('merged the local edits in 1 file with the new version from the remote: a.md. They are still not committed.');
  }, 90_000);

  test('the cron and the reconcile behind gbrain\'s own schedule do the same, and say so', async () => {
    await withEnv(ENV, async () => {
      const cron = editedHere(2);
      expect(divergenceSafePull(cron.here, 'main')).toMatchObject({ status: 'advanced', to: cron.tip, detail: expect.stringContaining('a.md') });
      expect({ state: read(cron.here, 'a.md'), status: cron.status() }).toEqual({ state: BOTH, status: ' M a.md' });
      const own = editedHere(2);
      expect(await reconcileCheckout(own.here, { publish: true })).toMatchObject({ status: 'fast_forwarded', merged_edits: { files: ['a.md'] } });
      expect({ state: read(own.here, 'a.md'), status: own.status(), head: own.head() }).toEqual({ state: BOTH, status: ' M a.md', head: own.tip });
    });
  }, 90_000);

  test('a push of another file leaves a checkout past the edits too, and does not publish them', () => {
    const c = editedHere(2);
    put(c.here, 'mine.md', 'mine\n');
    const doc = JSON.parse(cli(c, '-m', 'Mine', '--json', '--', 'mine.md').out);
    expect({ outcome: doc.outcome, checkout: doc.checkout, merged: doc.merged_edits.files, here: read(c.here, 'a.md'), status: c.status() }).toEqual({ outcome: 'pushed', checkout: 'advanced', merged: ['a.md'], here: BOTH, status: ' M a.md' });
    expect(git(c.here, 'show', 'origin/main:a.md')).toBe(text({ 2: 'theirs' }).trimEnd());
  }, 60_000);

  test('nothing at all changes while the checkout is less than an hour behind, beside a conflict, or right after a file was saved; the last wait ends after 6 hours', () => {
    const early = editedHere(0), beside = editedHere(20, ['a.md'], here => put(here, 'conflict.md', text({ 2: 'mine' }))), busy = editedHere(3), long = editedHere(7);
    for (const c of [busy, long]) put(c.here, 'a.md', MINE);
    for (const [c, kinds] of [[early, ['merges']], [beside, ['conflicts', 'merges']], [busy, ['merges']]] as const) {
      git(c.here, 'fetch', '-q');
      const before = state(c, 'a.md', 'conflict.md'), doc = pull(c);
      expect({ status: doc.status, kinds: doc.blocking.map((b: { kind: string }) => b.kind).sort(), merged: doc.merged_edits }).toEqual({ status: 'lagging', kinds: [...kinds], merged: undefined });
      expect(state(c, 'a.md', 'conflict.md')).toEqual(before);
    }
    const asked = pull(beside).notices[0].user_message;
    expect(asked).toContain('conflict.md');
    expect(asked).toContain('1 more merges without a question once that is settled.');
    expect({ status: pull(long).status, here: read(long.here, 'a.md') }).toEqual({ status: 'advanced', here: BOTH });
  }, 120_000);

  test('a move that Git refuses after the merge puts every file and the index back', () => {
    const c = editedHere(2, ['a.md', 'b.md'], here => git(here, 'add', 'b.md'));
    git(c.here, 'fetch', '-q');
    const before = state(c, 'a.md', 'b.md');
    let seen: string[] = [];
    expect(moveOverEdits(c.here, c.tip, ['a.md', 'b.md'], () => { seen = [read(c.here, 'a.md'), read(c.here, 'b.md')]; return { code: 1, stdout: '', stderr: 'refused' }; })).toBeNull();
    expect({ seen, after: state(c, 'a.md', 'b.md') }).toEqual({ seen: [BOTH, BOTH], after: before });
  }, 60_000);

  test('an error after Git has moved the checkout does not take the remote\'s change back out', () => {
    const c = editedHere(2, ['a.md', 'b.md'], here => git(here, 'add', 'b.md'));
    git(c.here, 'fetch', '-q');
    const done = moveOverEdits(c.here, c.tip, ['a.md', 'b.md'], () => { git(c.here, 'merge', '-q', '--ff-only', c.tip); throw new Error('disk full'); });
    expect({ files: done?.files, head: c.head(), here: [read(c.here, 'a.md'), read(c.here, 'b.md')], status: c.status() }).toEqual({ files: ['a.md', 'b.md'], head: c.tip, here: [BOTH, BOTH], status: ' M a.md\nM  b.md' });
  }, 60_000);

  test('what somebody does while the files are merged stays: a file saved, deleted or staged meanwhile', () => {
    const c = editedHere(2, ['a.md', 'b.md', 'c.md']);
    git(c.here, 'fetch', '-q');
    expect(moveOverEdits(c.here, c.tip, ['a.md', 'b.md', 'c.md'], () => { rmSync(join(c.here, 'a.md')); put(c.here, 'b.md', 'saved just now\n'); return { code: 1, stdout: '', stderr: 'refused' }; })).toBeNull();
    expect({ status: c.status(), b: read(c.here, 'b.md'), c: read(c.here, 'c.md'), backup: git(c.here, 'for-each-ref', 'refs/gbrain').includes('merged-') }).toEqual({ status: ' D a.md\n M b.md\n M c.md', b: 'saved just now\n', c: MINE, backup: true });
  }, 60_000);

  test('a run that is killed between the merge and the move loses nothing, and the next one finishes', () => {
    const c = editedHere(2);
    git(c.here, 'fetch', '-q');
    const code = `const { moveOverEdits } = await import(${JSON.stringify(join(REPO, 'src/core/git/merge-edits.ts'))}); moveOverEdits(${JSON.stringify(c.here)}, ${JSON.stringify(c.tip)}, ['a.md'], () => process.kill(process.pid, 'SIGKILL'));`;
    spawnSync(process.execPath, ['-e', code], { env: { ...process.env, ...ENV } as NodeJS.ProcessEnv });
    expect({ head: c.head(), here: read(c.here, 'a.md') }).toEqual({ head: c.before, here: BOTH });
    const then = new Date(Date.now() - 600_000); utimesSync(join(c.here, 'a.md'), then, then);
    expect({ status: pull(c).status, head: c.head(), here: read(c.here, 'a.md'), dirty: c.status() }).toEqual({ status: 'advanced', head: c.tip, here: BOTH, dirty: ' M a.md' });
  }, 60_000);

  test('what gbrain can\'t write back exactly stays with its owner: another mode, a second name, another staged version, mixed line endings, a hidden mark, a filter or a merge driver of their own', () => {
    const cases: Record<string, (here: string) => void> = {
      mode: here => chmodSync(join(here, 'a.md'), 0o755),
      link: here => linkSync(join(here, 'a.md'), join(here, 'second.md')),
      staged: here => { put(here, 'a.md', text({ 7: 'staged' })); git(here, 'add', 'a.md'); put(here, 'a.md', MINE); },
      endings: here => { git(here, 'config', 'core.autocrlf', 'input'); put(here, 'a.md', MINE.replace('line 7\n', 'line 7\r\n')); },
      hidden: here => git(here, 'update-index', '--assume-unchanged', 'a.md'),
      driver: here => { put(here, '.git/info/attributes', '*.md merge=ours\n'); git(here, 'config', 'merge.ours.driver', 'true'); },
      defaultDriver: here => { git(here, 'config', 'merge.take.driver', 'cp %B %A'); git(here, 'config', 'merge.default', 'take'); },
      builtInDriver: here => { put(here, '.git/info/attributes', '*.md merge=text\n'); git(here, 'config', 'merge.text.driver', 'cp %B %A'); },
      filter: here => { put(here, '.git/info/attributes', '*.md filter=own\n'); git(here, 'config', 'filter.own.clean', 'grep -v secret'); put(here, 'a.md', `${MINE}secret\n`); },
    };
    for (const [name, change] of Object.entries(cases)) {
      const c = editedHere(2, ['a.md'], change);
      git(c.here, 'fetch', '-q');
      const before = state(c, 'a.md'), doc = pull(c);
      expect({ name, status: doc.status, kind: doc.blocking[0].kind === 'merges', after: state(c, 'a.md') }).toEqual({ name, status: 'lagging', kind: false, after: before });
    }
  }, 120_000);
});

/** One incoming edit of a.md; here, an edit of another file and, with `blocked`, a different edit of a.md. */
function lagged(hoursAgo: number, blocked = false) {
  const c = checkout({ 'a.md': text(), 'other.md': 'old\n' }, there => put(there, 'a.md', text({ 2: 'theirs' })), hoursAgo);
  put(c.here, 'other.md', 'mine\n');
  if (blocked) put(c.here, 'a.md', text({ 2: 'mine' }));
  return c;
}
/** As if the remote was last read `hours` ago. */
function lastRead(c: Checkout, hours: number) {
  const at = new Date(Date.now() - hours * HOUR), dir = join(c.here, '.git');
  for (const name of ['FETCH_HEAD', 'brain-fetched/refs/remotes/origin/main', 'logs/refs/remotes/origin/main', 'logs/refs/remotes/origin/HEAD']) if (existsSync(join(dir, name))) utimesSync(join(dir, name), at, at);
}

describe('a checkout catches up without anyone asking', () => {
  test('the scheduled pull leaves a checkout that is being edited alone for an hour, then moves it past every file it does not have to change', () => {
    const fresh = lagged(0);
    expect(cli(fresh, '--pull', '--require-clean').code).toBe(0);
    expect(fresh.head()).toBe(fresh.before);
    const late = lagged(2), r = cli(late, '--pull', '--require-clean', '--json');
    expect({ code: r.code, status: JSON.parse(r.out).status, head: late.head(), incoming: read(late.here, 'a.md'), mine: read(late.here, 'other.md'), dirty: late.status() })
      .toEqual({ code: 0, status: 'advanced', head: late.tip, incoming: text({ 2: 'theirs' }), mine: 'mine\n', dirty: ' M other.md' });
  }, 60_000);

  test('a file deleted or renamed here without git add does not come back with the remote\'s change: it is named, and its step works', async () => {
    const c = lagged(7), other = lagged(7);
    renameSync(join(c.here, 'a.md'), join(c.here, 'renamed.md')); rmSync(join(other.here, 'a.md'));
    git(other.here, 'commit', '-qm', 'local', 'other.md');
    const before = [c.status(), other.status()];
    const runs = [pull(c), JSON.parse(cli(c, '--pull', '--require-clean', '--json').out), await withEnv(ENV, () => reconcileCheckout(other.here, { publish: false }))];
    expect(runs.map(r => [r.status, r.blocking.map((b: { path: string; kind: string }) => [b.path, b.kind])])).toEqual(['lagging', 'skipped_dirty', 'lagging'].map(status => [status, [['a.md', 'removed_here']]]));
    expect([c.status(), other.status()]).toEqual(before);
    execFileSync('bash', ['-c', /\((git -C [^)]*restore .*)\)\.$/.exec(runs[0].blocking[0].next)![1]!]);
    expect({ status: pull(c).status, head: c.head(), here: read(c.here, 'a.md'), dirty: c.status() }).toEqual({ status: 'advanced', head: c.tip, here: text({ 2: 'theirs' }), dirty: ' M other.md\n?? renamed.md' });
    const odd = checkout({ ' led.md': 'old\n', ':(literal)x.md': 'old\n' }, there => { put(there, ' led.md', 'new\n'); put(there, ':(literal)x.md', 'new\n'); });
    for (const p of [' led.md', ':(literal)x.md']) rmSync(join(odd.here, p));
    expect({ files: pull(odd).blocked_files.edited.sort(), head: odd.head() }).toEqual({ files: [' led.md', ':(literal)x.md'], head: odd.before });
    const stopped = lagged(0); git(stopped.here, 'fetch', '-q'); rmSync(join(stopped.here, 'a.md'));
    writeFileSync(join(stopped.here, '.git/gbrain-unfinished-move.json'), JSON.stringify({ from: stopped.before, to: stopped.tip, own: [] }));
    expect({ status: pull(stopped).status, here: read(stopped.here, 'a.md') }).toEqual({ status: 'advanced', here: text({ 2: 'theirs' }) });
    const both = lagged(0); rmSync(join(both.here, 'other.md'));
    expect({ status: pull(both).status, dirty: both.status() }).toEqual({ status: 'advanced', dirty: ' D other.md' });
  }, 90_000);

  test('the cron says which file holds a checkout back, and changes nothing', async () => {
    await withEnv(ENV, async () => {
      const c = lagged(2, true), before = { head: c.before, status: c.status(), mine: text({ 2: 'mine' }) };
      const r = divergenceSafePull(c.here, 'main');
      expect(r).toMatchObject({ status: 'skipped_dirty', detail: expect.stringContaining('a.md') });
      expect({ head: c.head(), status: c.status(), mine: read(c.here, 'a.md') }).toEqual(before);
      expect(divergenceSafePull(lagged(0, true).here, 'main')).toEqual({ status: 'skipped_dirty' });
    });
  }, 60_000);

  test('local commits that are not published automatically no longer keep the remote\'s changes out, and are still not pushed', async () => {
    await withEnv(ENV, async () => {
      const c = lagged(2);
      git(c.here, 'commit', '-qam', 'mine');
      const mine = c.head(), remote = () => git(c.there, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0];
      expect(await reconcileCheckout(c.here, { publish: false, dryRun: true })).toMatchObject({ status: 'unpublished', ahead: 1, behind: 1 });
      expect(c.head()).toBe(mine);
      expect(await reconcileCheckout(c.here, { publish: false })).toMatchObject({ status: 'unpublished', ahead: 1, behind: 1, integrated: 1, held: true });
      expect({ incoming: read(c.here, 'a.md'), mine: read(c.here, 'other.md'), behind: git(c.here, 'rev-list', '--count', 'HEAD..@{u}'), kept: git(c.here, 'merge-base', mine, 'HEAD'), remote: remote() })
        .toEqual({ incoming: text({ 2: 'theirs' }), mine: 'mine\n', behind: '0', kept: mine, remote: c.tip });
      const conflict = lagged(2, true);
      git(conflict.here, 'commit', '-qam', 'mine');
      const at = conflict.head(), refused = await reconcileCheckout(conflict.here, { publish: false }).then(() => null, e => e as { code: string });
      expect({ code: refused?.code, head: conflict.head(), status: conflict.status() }).toEqual({ code: 'integrate_conflict', head: at, status: '' });
    });
  }, 90_000);

  test('a remote whose history was rewritten is not merged into unpublished local commits', async () => {
    await withEnv(ENV, async () => {
      const c = lagged(2);
      git(c.here, 'checkout', '-q', '--', 'other.md'); git(c.here, 'pull', '-q');
      put(c.here, 'other.md', 'mine\n'); git(c.here, 'commit', '-qam', 'mine');
      const mine = c.head();
      git(c.there, 'reset', '-q', '--hard', 'HEAD~1'); put(c.there, 'a.md', text({ 3: 'rewritten' })); git(c.there, 'commit', '-qam', 'rewritten'); git(c.there, 'push', '-qf');
      const refused = await reconcileCheckout(c.here, { publish: false }).then(() => null, e => e as { code: string });
      expect({ code: refused?.code, head: c.head(), status: c.status() }).toEqual({ code: 'upstream_rewritten', head: mine, status: '' });
    });
  }, 60_000);

  test('an agent that saves a page hears about a checkout behind for 6 hours, unless its last push has a problem of its own', async () => {
    await withEnv({ ...ENV, GBRAIN_HOME: mkdtempSync(join(base, 'home-')) }, async () => {
      const status = (hours: number) => { const c = lagged(hours, true); git(c.here, 'fetch', '-q'); return { c, last: lastPushStatusOf(c.here) }; };
      expect(status(5).last.source).not.toBe('checkout_behind');
      const { c, last } = status(7);
      expect(last).toMatchObject({ status: 'needs_attention', source: 'checkout_behind' });
      expect(last.detail).toContain('7 hours');
      expect(last.detail).toContain(`gbrain git commit-push --pull --path ${c.here}`);
    });
  }, 60_000);
});

const doctor = async (engine: BrainEngine) => ((await gitWriterEntry.run({ engine, progress: { heartbeat() {} } } as unknown as DoctorContext)) as Check[]).find(c => c.name === 'checkout_lagging')!;

for (const arm of pathologicalArms()) {
  describe(`with an engine (${arm.backend})`, () => {
    test('gbrain doctor: a warning that names the files, a failure after 6 hours with files in the way or 12 hours without, and how old its view of the remote is', async () => {
      await withProbeEngine(arm.databaseUrl, async (engine: BrainEngine) => {
        await withEnv(ENV, async () => {
          const look = async (c: Checkout) => {
            git(c.here, 'fetch', '-q');
            await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('notes','notes',$1) ON CONFLICT(id) DO UPDATE SET local_path=$1", [c.here]);
            return doctor(engine);
          };
          const early = await look(everyKind(3));
          expect(early.status).toBe('warn');
          expect((early.details as { checkouts: Array<{ blocking: Array<{ path: string; kind: string; next: string }> }> }).checkouts[0]!.blocking.map(b => `${b.path} ${b.kind}`).sort())
            .toEqual(['conflict.md conflicts', 'gone-here.md removed_here', 'gone-there.md removed_upstream', 'merges.md merges', 'note.md untracked']);
          for (const p of ['conflict.md', 'gone-here.md', 'gone-there.md', 'merges.md', 'note.md']) expect(early.message).toContain(p);
          expect(early.message).toContain('last fetched 0 minutes ago');

          const blocked = await look(everyKind(7));
          expect(blocked).toMatchObject({ status: 'fail', fix: { ask_user: true, actor: 'user' } });
          expect(blocked.fix!.user_message).toContain('7 hours');

          const plain = (hours: number) => { const c = checkout({ 'a.md': 'old\n' }, there => put(there, 'a.md', 'new\n'), hours); put(c.here, 'other.md', 'mine\n'); return c; };
          expect(await look(plain(7))).toMatchObject({ status: 'warn', fix: { argv: expect.arrayContaining(['--pull']) } });
          const late = plain(13);
          expect(await look(late)).toMatchObject({ status: 'fail', fix: { argv: ['gbrain', 'git', 'commit-push', '--pull', '--path', late.here] } });
          expect(cli(late, '--pull').code).toBe(0);
          const level = await doctor(engine);
          expect({ status: level.status, age: level.message.includes('last fetch was 0 minutes ago') }).toEqual({ status: 'ok', age: true });
        });
      });
    }, 180_000);

    test('gbrain doctor: a last fetch older than 12 hours is no proof, so it asks the remote and writes nothing', async () => {
      await withProbeEngine(arm.databaseUrl, async (engine: BrainEngine) => {
        await withEnv(ENV, async () => {
          const look = async (c: Checkout, hours: number) => {
            lastRead(c, hours);
            await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('notes','notes',$1) ON CONFLICT(id) DO UPDATE SET local_path=$1", [c.here]);
            return doctor(engine);
          };
          const moved = lagged(1);
          expect((await look(moved, 11)).status).toBe('ok');
          const known = git(moved.here, 'rev-parse', '@{u}'), stale = await look(moved, 13);
          expect(stale).toMatchObject({ status: 'fail', message: expect.stringContaining('changes this machine has not read'), fix: { argv: ['gbrain', 'git', 'commit-push', '--pull', '--path', moved.here] } });
          expect(git(moved.here, 'rev-parse', '@{u}')).toBe(known);
          expect(cli(moved, '--pull').code).toBe(0);
          expect((await look(moved, 13)).status).toBe('ok');
          git(moved.here, 'remote', 'set-url', 'origin', join(moved.dir, 'gone.git'));
          expect(await look(moved, 13)).toMatchObject({ status: 'warn', message: expect.stringContaining('did not answer') });
        });
      });
    }, 120_000);

    test('gbrain doctor: a branch that follows one of another name only warns, and a move to another engine is not stopped', async () => {
      await withProbeEngine(arm.databaseUrl, async (engine: BrainEngine) => {
        await withEnv(ENV, async () => {
          const c = checkout({ 'a.md': 'old\n' }, there => put(there, 'a.md', 'new\n'), 13);
          git(c.here, 'fetch', '-q'); await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('notes','notes',$1)", [c.here]);
          expect((await doctor(engine)).status).toBe('fail');
          expect(await withEnv({ GBRAIN_GRADUATION_RUN: 'run-1' }, () => doctor(engine))).toMatchObject({ status: 'warn', details: { graduation_exempt: true } });
          git(c.here, 'branch', '-m', 'new-cart');
          expect((await doctor(engine)).status).toBe('warn');
        });
      });
    }, 120_000);

    test('doctor for a caller on another machine: how far behind and how many files, no file name, and nothing of a source they were not given', async () => {
      await withProbeEngine(arm.databaseUrl, async (engine: BrainEngine) => {
        await withEnv(ENV, async () => {
          const source = (id: string, path: string) => engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [id, path]);
          const behind = (...files: string[]) => { const c = checkout({ '.gitignore': 'kept/\n' }, there => { for (const f of files) { put(there, f, 'theirs\n'); git(there, 'add', '-f', f); } }, 7); for (const f of files) put(c.here, f, 'mine\n'); git(c.here, 'fetch', '-q'); return c.here; };
          const shared = behind('kept/shared-file.md', 'wiki/kept/wiki-file.md');
          await source('team', behind('kept/team-file.md')); await source('other-notes', behind('kept/other-file.md'));
          const half = behind('kept/half-file.md'), link = `${half}-link`; symlinkSync(half, link);
          await source('half', link); await source('unborn', join(link, 'not-there-yet'));
          await source('top', shared); await source('wiki', join(shared, 'wiki'));
          const ask = async (only: string[], grant: string[], transport: string) => {
            const r = await dispatchToolCall(engine, 'run_doctor', { only }, { remote: true, transport, sourceId: grant[0], config: { engine: engine.kind },
              auth: { token: 't', clientId: 'c', clientName: 'c', scopes: ['read', 'admin'], sourceId: grant[0], allowedSources: grant } } as never);
            const report = JSON.parse((r as unknown as { content: Array<{ text: string }> }).content[0]!.text) as { checks: Check[] };
            return { all: JSON.stringify(r), lag: report.checks.find(c => c.name === 'checkout_lagging') };
          };
          for (const transport of ['http', 'stdio']) for (const only of [['checkout_lagging'], [...PAGE_CHECK_NAMES]]) {
            const team = await ask(only, ['team'], transport);
            expect(team.lag).toMatchObject({ status: 'fail', details: { checkouts: [{ source_ids: ['team'], blocking_count: 1 }] } });
            expect(team.lag!.message).toContain('1 file exists only on this machine');
            expect(team.all).not.toMatch(/-file\.md|other-notes/);
          }
          for (const grant of ['top', 'wiki', 'half']) { const r = await ask(['checkout_lagging'], [grant], 'http'); expect(r.lag?.details?.checkouts ?? []).toEqual([]); expect(r.all).not.toContain('-file.md'); }
          const both = await ask(['checkout_lagging'], ['team', 'other-notes', 'top', 'wiki'], 'http');
          expect([(both.lag!.details!.checkouts as unknown[]).length, both.all.includes('-file.md')]).toEqual([3, false]);
          const here = JSON.stringify(await buildChecks(engine, ['--json', '--only', 'checkout_lagging', '--scope=brain'], undefined, undefined, undefined, { remote: false }));
          for (const f of ['team', 'other', 'shared', 'wiki']) expect(here).toContain(`${f}-file.md`);
        });
      });
    }, 180_000);

    test('a managed checkout is refreshed over an edit and a new folder that already hold the incoming content, and stops at one that differs', async () => {
      await withProbeEngine(arm.databaseUrl, async (engine: BrainEngine) => {
        await withRefreshFixture(engine, async f => {
          const text = page('Alpha one', 'The second alpha observation.'), fresh = page('Alpha two', 'A page in a new folder.'), at = join(f.root, 'alpha/one.md');
          f.push('alpha/one.md', text);
          const tip = f.push('alpha/deep/two.md', fresh), before = f.head();
          put(f.root, 'alpha/deep/two.md', fresh); put(f.root, 'alpha/deep/other.md', page('Mine', 'Only here.'));
          writeFileSync(at, page('Alpha one', 'Something else.'));
          const error = await refreshWorktree(f.engine, f.alpha).then(() => null, e => e as { code: string; message: string });
          expect({ code: error?.code, one: error?.message.includes('alpha/one.md'), two: error?.message.includes('alpha/deep'), head: f.head() }).toEqual({ code: 'refresh_dirty', one: true, two: false, head: before });
          writeFileSync(at, text);
          expect((await refreshWorktree(f.engine, f.alpha)).status).toBe('completed');
          expect({ head: f.head(), one: readFileSync(at, 'utf8'), other: existsSync(join(f.root, 'alpha/deep/other.md')) }).toEqual({ head: tip, one: text, other: true });
          rmSync(join(f.root, 'alpha/deep/other.md'));
          git(f.upstream, 'mv', 'alpha/deep', 'alpha/archive'); symlinkSync('archive', join(f.upstream, 'alpha/deep')); git(f.upstream, 'add', '-A'); git(f.upstream, 'commit', '-qm', 'moved'); git(f.upstream, 'push', '-q');
          const staged = page('New', 'Staged, in no commit.');
          put(f.root, 'alpha/deep/new.md', staged); git(f.root, 'add', 'alpha/deep/new.md');
          const stop = await refreshWorktree(f.engine, f.alpha).then(() => null, e => e as { code: string; message: string });
          expect({ code: stop?.code, named: stop?.message.includes('alpha/deep/new.md'), head: f.head(), text: read(f.root, 'alpha/deep/new.md') }).toEqual({ code: 'refresh_dirty', named: true, head: tip, text: staged });
        });
      });
    }, 180_000);
  });
}

test('a checkout with hundreds of local changes: only the few that differ are named, and the text stays readable', () => {
  const names = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}/${String(i + 1).padStart(3, '0')}.md`);
  const edited = names(170, 'pages'), deleted = names(30, 'old'), extra = names(430, 'inbox');
  const c = checkout(Object.fromEntries([...edited, ...deleted].map(p => [p, text()])), there => {
    for (const p of edited) put(there, p, text({ 2: 'theirs' }));
    for (const p of deleted.slice(0, 24)) rmSync(join(there, p));
    for (const p of deleted.slice(24)) put(there, p, text({ 2: 'theirs' }));
    for (const p of extra.slice(0, 320)) put(there, p, 'theirs\n');
  }, 15);
  edited.forEach((p, i) => put(c.here, p, i < 136 ? text({ 2: 'theirs' }) : i < 162 ? text({ 2: 'theirs', 11: 'mine' }) : text({ 2: 'mine' })));
  git(c.here, 'rm', '-q', ...deleted);
  extra.forEach((p, i) => put(c.here, p, i < 317 ? 'theirs\n' : 'mine\n'));
  const before = c.status(), doc = pull(c);
  const count = (kind: string) => doc.blocking.filter((b: { kind: string }) => b.kind === kind).length;
  expect({ merges: count('merges'), conflicts: count('conflicts'), removed_here: count('removed_here'), untracked: count('untracked'), all: doc.blocking.length }).toEqual({ merges: 26, conflicts: 8, removed_here: 6, untracked: 3, all: 43 });
  expect(c.status()).toBe(before);
  const { err } = cli(c, '--pull');
  if (process.env.GBRAIN_TEST_SHOW) console.log(err);
  expect(err).toContain('26 files have local edits that merge with the incoming versions: pages/137.md');
  expect(err).toContain('and 6 more');
  expect(err).not.toContain('pages/001.md');
  expect(err.length).toBeLessThan(9_000);
}, 120_000);
