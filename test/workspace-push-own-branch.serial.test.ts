/**
 * #13529: `gbrain sources push`, which the Stop hook also starts by itself, publishes a checkout to its own branch of origin or
 * not at all. From a branch of one's own it used to put the unfinished work on origin's default branch.
 *
 * Real git, a local bare origin, the real hooks and the real CLI for the push. Serial: mutates HOME, GBRAIN_HOME and the hook settings.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runBootstrap } from '../src/commands/bootstrap.ts';
import { runHook } from '../src/commands/hook.ts';
import { writeManifest } from '../src/core/bootstrap/format.ts';
import { readPushStatusForRoot } from '../src/core/workspace-push.ts';

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const T = 120_000;
const ENV = ['HOME', 'GBRAIN_HOME', 'CLAUDE_CODE_REMOTE', 'CLAUDE_CODE_REMOTE_SESSION_ID', 'GBRAIN_STOP_PUSH', 'GBRAIN_STOP_PUSH_DEBOUNCE_MIN', 'GBRAIN_HOOKS', 'GBRAIN_HOOK_LANE',
  'GBRAIN_ALLOW_UNVERIFIED_REMOTE', 'GBRAIN_GIT_ALLOW_FILE_TRANSPORT', 'GBRAIN_SKIP_STARTUP_HOOKS'] as const;

let saved: Record<string, string | undefined>, root: string, origin: string, ws: string, tip: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Example Writer', '-c', 'user.email=writer@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe', env: process.env }).trim();
const branches = () => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');
const onOrigin = (branch: string) => git(origin, 'show', `${branch}:MEMORY.md`);
const work = (text: string) => writeFileSync(join(ws, 'MEMORY.md'), `# Memory\n\n${text}\n`);
const cli = (args: string[], input?: string) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ws, env: { ...process.env }, ...(input === undefined ? {} : { input }) });
  return { status: r.status, out: r.stdout + r.stderr };
};
const push = (...args: string[]) => cli(['sources', 'push', '--path', ws, ...args]);

beforeEach(() => {
  saved = Object.fromEntries(ENV.map(key => [key, process.env[key]]));
  for (const key of ENV) delete process.env[key];
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gb-own-branch-')));
  Object.assign(process.env, { HOME: root, GBRAIN_HOME: root, GBRAIN_ALLOW_UNVERIFIED_REMOTE: '1', GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_STOP_PUSH_DEBOUNCE_MIN: '0' });
  origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  mkdirSync(seed);
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(seed, 'init', '-q', '-b', 'main');
  writeManifest(seed, { format_version: 1, initialized: true, agent_name: 'example-agent', created_by: 'example', created_at: '2026-01-01T00:00:00.000Z', source_id: 'workspace' });
  writeFileSync(join(seed, 'MEMORY.md'), '# Memory\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'init');
  git(seed, 'push', '-q', origin, 'main');
  ws = join(root, 'workspace');
  git(root, 'clone', '-q', origin, ws);
  tip = git(origin, 'rev-parse', 'main');
});
afterEach(() => {
  for (const key of ENV) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  rmSync(root, { recursive: true, force: true });
});

/** Nothing left the machine, and the draft is where it was. */
function nothingHappened(draft: string): void {
  expect([branches(), git(origin, 'rev-parse', 'main')]).toEqual([['main'], tip]);
  expect(git(ws, 'status', '--porcelain')).toBe('M MEMORY.md');
  expect(git(ws, 'show', ':MEMORY.md')).not.toContain(draft);
}

describe('a branch that origin does not have', () => {
  for (const [name, make] of [['made from here', ['switch', '-q', '-c', 'try-new-layout']], ['made from origin/main, which it then follows', ['switch', '-q', '-c', 'try-new-layout', 'origin/main']]] as const) {
    test(`${name}: nothing is pushed, and the answer says so and what to run`, () => {
      git(ws, ...make);
      work('Half a draft.');
      const r = push();
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('push_branch_unpublished');
      expect(r.out).toContain(`gbrain sources push --path ${ws} --branch try-new-layout`);
      nothingHappened('Half a draft.');
    }, T);
  }

  test('once the user publishes it, later pushes go there by themselves and main stays as it is', () => {
    git(ws, 'switch', '-q', '-c', 'try-new-layout', 'origin/main');
    work('Half a draft.');
    expect(push('--branch', 'try-new-layout').status).toBe(0);
    work('The whole draft.');
    const r = push();
    expect(r.status, r.out).toBe(0);
    expect(onOrigin('try-new-layout')).toContain('The whole draft.');
    expect(git(origin, 'rev-parse', 'main')).toBe(tip);
  }, T);

  test('the real Stop hook publishes nothing, and the next prompt says so, once', async () => {
    const log = console.log, error = console.error;
    console.log = console.error = () => {};
    try { expect(await runBootstrap(['attach', '--workspace', ws])).toBe(0); } finally { console.log = log; console.error = error; }
    git(ws, 'switch', '-q', '-c', 'try-new-layout');
    work('Half a draft.');
    const input = JSON.stringify({ session_id: 'example', cwd: ws });
    expect(cli(['hook', 'stop'], input).status).toBe(0);
    const until = Date.now() + 45_000;
    while (!readPushStatusForRoot(ws) && git(origin, 'rev-parse', 'main') === tip && Date.now() < until) await Bun.sleep(100);
    nothingHappened('Half a draft.');
    const prompt = async () => {
      let out = '';
      await runHook(['user-prompt'], { write: (text: string) => { out += text; }, spawnPush: () => {}, stdin: JSON.stringify({ session_id: 'example', cwd: ws, prompt: 'hello' }), cwd: ws });
      return out;
    };
    expect(await prompt()).toContain('branch try-new-layout is not on origin, so nothing was committed or pushed');
    expect(push().status).toBe(1);
    expect(await prompt()).not.toContain('try-new-layout');
  }, T);

  test('without work of its own it is nothing to push for the hooks', async () => {
    const log = console.log, error = console.error;
    console.log = console.error = () => {};
    try { await runBootstrap(['attach', '--workspace', ws]); } finally { console.log = log; console.error = error; }
    git(ws, 'add', '-A');
    git(ws, 'commit', '-q', '--allow-empty', '-m', 'attached');
    git(ws, 'push', '-q', 'origin', 'main');
    git(ws, 'switch', '-q', '-c', 'try-new-layout');
    const pushed: string[] = [];
    const stop = () => runHook(['stop'], { write: () => {}, spawnPush: (dir: string) => { pushed.push(dir); }, stdin: JSON.stringify({ session_id: 'example', cwd: ws }), cwd: ws });
    await stop();
    expect(pushed).toEqual([]);
    git(ws, 'commit', '-q', '--allow-empty', '-m', 'draft');
    await stop();
    expect(pushed).toEqual([ws]);
  }, T);
});

test('a detached HEAD: nothing is committed or pushed', () => {
  git(ws, 'switch', '-q', '--detach');
  work('Half a draft.');
  const r = push();
  expect(r.status, r.out).toBe(1);
  expect(r.out).toContain('git_detached_head');
  nothingHappened('Half a draft.');
}, T);

describe('as before', () => {
  test('the default branch, a branch with its own upstream, and the one named with --branch', () => {
    work('On main.');
    expect(push().status).toBe(0);
    expect(onOrigin('main')).toContain('On main.');
    git(ws, 'switch', '-q', '-c', 'notes');
    git(ws, 'push', '-q', '-u', 'origin', 'notes');
    work('On notes.');
    expect(push().status).toBe(0);
    expect(onOrigin('notes')).toContain('On notes.');
    expect(onOrigin('main')).toContain('On main.');
    expect(push('--branch', 'main').status).toBe(0);
    expect(onOrigin('main')).toContain('On notes.');
  }, T);

  test('a local name that differs from the one on origin, where Git itself is set to push that way', () => {
    git(ws, 'switch', '-q', '-c', 'desk', 'origin/main');
    git(ws, 'config', 'push.default', 'upstream');
    work('From the desk.');
    expect(push().status).toBe(0);
    expect([branches(), onOrigin('main')]).toEqual([['main'], expect.stringContaining('From the desk.')]);
  }, T);

  test('the first push to an empty origin', () => {
    const empty = join(root, 'empty.git');
    git(root, 'init', '-q', '--bare', empty);
    ws = join(root, 'fresh');
    mkdirSync(ws);
    git(ws, 'init', '-q', '-b', 'brain');
    git(ws, 'remote', 'add', 'origin', empty);
    work('First.');
    for (const text of ['First.', 'Second.']) { work(text); expect(push().status).toBe(0); }
    origin = empty;
    expect(onOrigin('brain')).toContain('Second.');
  }, T);
});
