/**
 * #13529: `gbrain sources push`, which the Stop hook also starts by itself, publishes a checkout to its own branch of origin or
 * not at all. From a branch of one's own it used to put the unfinished work on origin's default branch.
 *
 * Real git, a local bare origin, the real hooks and the real CLI for the push. Serial: mutates HOME, GBRAIN_HOME and the hook settings.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runBootstrap } from '../src/commands/bootstrap.ts';
import { bootstrapDoctorChecks } from '../src/commands/doctor/bootstrap-checks.ts';
import { runHook } from '../src/commands/hook.ts';
import { writeManifest } from '../src/core/bootstrap/format.ts';
import { readPushStatusForRoot, settledByItself } from '../src/core/workspace-push.ts';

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

  test('a hook that pushes after the commit finds the branch named, not the one it followed', () => {
    git(ws, 'switch', '-q', '-c', 'try', 'origin/main');
    writeFileSync(join(ws, '.git', 'hooks', 'post-commit'), '#!/bin/sh\ngit config branch.try.merge > .git/went-to\n', { mode: 0o755 });
    work('Half a draft.');
    expect(push('--branch', 'try').status).toBe(0);
    expect(readFileSync(join(ws, '.git', 'went-to'), 'utf8').trim()).toBe('refs/heads/try');
  }, T);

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

  for (const [name, how, make] of [['a shallow clone', ['--depth', '1'], ['main']], ['a clone of one branch', ['--single-branch'], []], ['a clone whose branch follows origin/main', [], ['origin/main']]] as const) {
    test(`in ${name}, too, later pushes go where the user published it`, () => {
      ws = join(root, 'other');
      git(root, 'clone', '-q', ...how, `file://${origin}`, ws);
      git(ws, 'switch', '-q', '-c', 'try-new-layout', ...make);
      work('Half a draft.');
      expect(push().out).toContain('push_branch_unpublished');
      for (const [text, ...args] of [['Half a draft.', '--branch', 'try-new-layout'], ['More.'], ['The whole draft.']] as const) {
        work(text);
        const r = push(...args);
        expect(r.status, r.out).toBe(0);
        expect(onOrigin('try-new-layout')).toContain(text);
      }
      expect(git(origin, 'rev-parse', 'main')).toBe(tip);
    }, T);
  }

  for (const prune of [true, false]) {
    test(`a branch that was deleted on origin is not made again (${prune ? 'seen' : 'not seen'} by git fetch --prune)`, () => {
      git(ws, 'switch', '-q', '-c', 'try-new-layout');
      git(ws, 'push', '-q', '-u', 'origin', 'try-new-layout');
      git(origin, 'branch', '-D', 'try-new-layout');
      if (prune) git(ws, 'fetch', '-q', '--prune');
      work('Half a draft.');
      expect(push().out).toContain('push_branch_unpublished');
      nothingHappened('Half a draft.');
    }, T);
  }

  test('the default branch is not made again after it was renamed on origin', () => {
    git(origin, 'branch', '-m', 'main', 'trunk');
    git(ws, 'fetch', '-q', '--prune');
    work('Half a draft.');
    expect(push().out).toContain('push_branch_unpublished');
    expect(branches()).toEqual(['trunk']);
  }, T);

  test("somebody else's branch of the same name gets nothing from one that follows origin/main", () => {
    git(ws, 'push', '-q', 'origin', 'main:try-new-layout');
    git(ws, 'switch', '-q', '-c', 'try-new-layout', 'origin/main');
    work('Half a draft.');
    expect(push().out).toContain('branch try-new-layout follows origin/main and was never published itself');
    expect(git(origin, 'rev-parse', 'try-new-layout')).toBe(tip);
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
    const said = await prompt();
    expect(said).toContain('branch try-new-layout is not on origin, so nothing was committed or pushed');
    expect(said).toContain(`gbrain sources push --path ${ws} --branch try-new-layout`);
    expect(push().status).toBe(1);
    expect(await prompt()).not.toContain('try-new-layout');
    git(ws, 'commit', '-qam', 'draft');
    git(ws, 'switch', '-q', 'main');
    expect(settledByItself(readPushStatusForRoot(ws)!)).toBe(false);
    git(ws, 'switch', '-q', 'try-new-layout');
    expect(JSON.stringify(await bootstrapDoctorChecks(null))).toContain(`gbrain sources push --path ${ws} --branch try-new-layout`);
  }, T);

  for (const [name, follow, here] of [['in a clone', [], ''], ['in a folder that was made here', [], 'made'], ['in a folder that was made here, following origin/main', ['origin/main'], 'made']] as const) {
    test(`somebody else's branch of the same name gets nothing ${name}`, () => {
      if (here) {
        const empty = join(root, 'empty.git');
        git(root, 'init', '-q', '--bare', '-b', 'main', empty);
        ws = join(root, here);
        mkdirSync(ws);
        git(ws, 'init', '-q', '-b', 'main');
        git(ws, 'remote', 'add', 'origin', empty);
        origin = empty;
        work('First.');
        expect(push().status).toBe(0);
      }
      const there = join(root, 'there');
      git(root, 'clone', '-q', origin, there);
      git(there, 'switch', '-q', '-c', 'try-new-layout');
      git(there, 'commit', '-q', '--allow-empty', '-m', 'theirs');
      git(there, 'push', '-q', 'origin', 'try-new-layout');
      const theirs = git(origin, 'rev-parse', 'try-new-layout');
      git(ws, 'fetch', '-q');
      git(ws, 'switch', '-q', '-c', 'try-new-layout', '--no-track', 'main');
      if (follow.length) git(ws, 'branch', '-q', '-u', ...follow);
      work('Half a draft.');
      const r = push();
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('push_branch_unpublished');
      expect(git(origin, 'rev-parse', 'try-new-layout')).toBe(theirs);
      expect(git(ws, 'status', '--porcelain')).toBe('M MEMORY.md');
      expect(push('--branch', 'try-new-layout').status).toBe(0);
      work('More of it.');
      expect(push().status).toBe(0);
      expect(onOrigin('try-new-layout')).toContain('More of it.');
    }, T);
  }

  test('two workspaces on a detached HEAD are named one prompt after the other, each with its command', async () => {
    const all = [ws, join(root, 'second')];
    git(root, 'clone', '-q', origin, all[1]!);
    for (const dir of all) { ws = dir; git(ws, 'switch', '-q', '--detach'); work('Half a draft.'); expect(push().status).toBe(1); }
    let said = '';
    for (const _ of all) await runHook(['user-prompt'], { write: (text: string) => { said += text; }, spawnPush: () => {}, stdin: JSON.stringify({ session_id: 'example', cwd: ws, prompt: 'hello' }), cwd: ws });
    for (const dir of all) expect(said).toContain(`git -C ${dir} switch <branch>`);
  }, T);

  test('two workspaces that wait for an answer are named one prompt after the other, each with its command', async () => {
    const all = [ws, join(root, 'second')];
    git(root, 'clone', '-q', origin, all[1]!);
    for (const [n, dir] of all.entries()) {
      ws = dir;
      git(ws, 'switch', '-q', '-c', `try-${n}`);
      work('Half a draft.');
      expect(push().status).toBe(1);
    }
    let said = '';
    for (const _ of all) await runHook(['user-prompt'], { write: (text: string) => { said += text; }, spawnPush: () => {}, stdin: JSON.stringify({ session_id: 'example', cwd: ws, prompt: 'hello' }), cwd: ws });
    for (const [n, dir] of all.entries()) expect(said).toContain(`gbrain sources push --path ${dir} --branch try-${n}`);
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

test('two machines on one branch get each other\'s work; on a branch of its own a pull still brings in main', () => {
  git(ws, 'push', '-q', 'origin', 'main:notes');
  const here = ws, there = join(root, 'there');
  git(root, 'clone', '-q', origin, there);
  for (const dir of [here, there]) { git(dir, 'fetch', '-q'); git(dir, 'switch', '-q', 'notes'); }
  work('From the first machine.');
  expect(push().status).toBe(0);
  ws = there;
  const pull = () => cli(['sources', 'pull', '--path', ws]);
  expect(pull().out).toContain('(notes)');
  expect(readFileSync(join(ws, 'MEMORY.md'), 'utf8')).toContain('From the first machine.');
  ws = here;
  git(ws, 'switch', '-q', 'main');
  work('On main.');
  expect(push().status).toBe(0);
  ws = there;
  git(ws, 'switch', '-q', '-c', 'try-new-layout', 'origin/main');
  expect(pull().out).toContain('(main)');
  expect(readFileSync(join(ws, 'MEMORY.md'), 'utf8')).toContain('On main.');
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

const attach = async () => {
  const log = console.log, error = console.error;
  console.log = console.error = () => {};
  try { expect(await runBootstrap(['attach', '--workspace', ws])).toBe(0); } finally { console.log = log; console.error = error; }
};
const hook = async (event: string) => {
  let out = '';
  await runHook([event], { write: (text: string) => { out += text; }, spawnPush: () => {}, stdin: JSON.stringify({ session_id: 'example', cwd: ws, prompt: 'hello' }), cwd: ws });
  return out;
};

describe('a cloud session, whose folder is gone when it ends', () => {
  test('work on a new branch reaches that branch and not main, and the session start says where it goes', async () => {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    await attach();
    git(ws, 'add', '-A');
    git(ws, 'commit', '-q', '--allow-empty', '-m', 'attached');
    git(ws, 'push', '-q', 'origin', 'main');
    tip = git(origin, 'rev-parse', 'main');
    git(ws, 'switch', '-q', '-c', 'claude/notes-7f3k2');
    for (const text of ['First note.', 'Second note.']) {
      work(text);
      expect(cli(['hook', 'stop'], JSON.stringify({ session_id: 'example', cwd: ws })).status).toBe(0);
      const until = Date.now() + 45_000;
      while (!(branches().includes('claude/notes-7f3k2') && onOrigin('claude/notes-7f3k2').includes(text)) && Date.now() < until) await Bun.sleep(100);
      expect(onOrigin('claude/notes-7f3k2')).toContain(text);
    }
    expect(git(origin, 'rev-parse', 'main')).toBe(tip);
    expect(await hook('session-start')).toContain('pushed to the branch claude/notes-7f3k2, not to main');
  }, T);

  test("somebody else's branch of the same name still gets nothing", () => {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    git(ws, 'push', '-q', 'origin', `${git(ws, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'theirs')}:refs/heads/draft`);
    const theirs = git(origin, 'rev-parse', 'draft');
    git(ws, 'switch', '-q', '--no-track', '-c', 'draft');
    work('Half a draft.');
    expect(push().out).toContain('push_branch_unpublished');
    expect(git(origin, 'rev-parse', 'draft')).toBe(theirs);
  }, T);

  for (const ahead of [false, true]) test(`a branch that was pushed without -u gets the later notes too${ahead ? ', also with a commit of its own' : ''}`, () => {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    git(ws, 'switch', '-q', '-c', 'claude/notes');
    if (ahead) git(ws, 'commit', '-q', '--allow-empty', '-m', 'mine');
    git(ws, 'push', '-q', 'origin', 'claude/notes');
    work('A note.');
    expect(push().status).toBe(0);
    expect(onOrigin('claude/notes')).toContain('A note.');
    expect(git(origin, 'rev-parse', 'main')).toBe(tip);
  }, T);

  for (const name of ['stable', 'mine']) test(`a branch of origin that has only what main has gets nothing from a new one of that name: ${name}`, () => {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    if (name === 'mine') {
      git(ws, 'commit', '-q', '--allow-empty', '-m', 'mine');
      git(ws, 'push', '-q', 'origin', 'main');
    }
    git(origin, 'branch', name, 'main');
    git(ws, 'switch', '-q', '--no-track', '-c', name);
    work('Half a draft.');
    expect(push().out).toContain('push_branch_unpublished');
    expect(onOrigin(name)).not.toContain('Half a draft.');
  }, T);

  test('a push that ended before it reached origin leaves the name free for somebody else', () => {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    git(ws, 'switch', '-q', '-c', 'draft', 'origin/main');
    const refuse = join(ws, '.git', 'hooks', 'pre-commit');
    mkdirSync(join(ws, '.git', 'hooks'), { recursive: true });
    writeFileSync(refuse, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    work('Half a draft.');
    expect(push().status).toBe(1);
    expect(spawnSync('git', ['-C', ws, 'config', '--get', 'branch.draft.merge']).status).toBe(1);
    rmSync(refuse);
    git(origin, 'branch', 'draft', 'main');
    expect(push().out).toContain('push_branch_unpublished');
    expect(onOrigin('draft')).not.toContain('Half a draft.');
  }, T);

  test('a branch that was merged and deleted on origin is made again for the notes that come later', () => {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    git(ws, 'switch', '-q', '-c', 'claude/notes');
    work('First note.');
    expect(push().status).toBe(0);
    git(origin, 'branch', '-f', 'main', 'claude/notes');
    git(origin, 'branch', '-D', 'claude/notes');
    work('Second note.');
    const r = push();
    expect(r.status, r.out).toBe(0);
    expect([onOrigin('claude/notes').includes('Second note.'), onOrigin('main').includes('Second note.')]).toEqual([true, false]);
    git(origin, 'branch', '-D', 'claude/notes');
    work('Third note.');
    expect(push().out).toContain('upstream_rewritten');
    expect(branches()).toEqual(['main']);
  }, T);

  for (const [how, make] of [['a merge', ['merge', '-q', '--no-edit', 'FETCH_HEAD']], ['a cherry-pick', ['cherry-pick', 'FETCH_HEAD']], ['a rebase', ['rebase', '-q', 'FETCH_HEAD']]] as const) test(`a shallow clone keeps its notes after ${how} and a push without -u, and says that main lacks them`, async () => {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    const seed = join(root, 'seed'), url = git(ws, 'remote', 'get-url', 'origin');
    await attach();
    git(ws, 'add', '-A');
    git(ws, 'commit', '-q', '--allow-empty', '-m', 'attached');
    git(ws, 'push', '-q', 'origin', 'main');
    git(seed, 'pull', '-q', origin, 'main');
    git(ws, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
    git(ws, 'switch', '-q', '-c', 'claude/notes');
    writeFileSync(join(ws, 'PLAN.md'), 'A plan.\n');
    git(ws, 'add', '.');
    git(ws, 'commit', '-qm', 'plan');
    writeFileSync(join(seed, 'OTHER.md'), 'Other.\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-qm', 'other');
    git(seed, 'push', '-q', origin, 'main');
    git(ws, 'fetch', '-q', url, 'main');
    git(ws, '-c', 'user.name=E', '-c', 'user.email=e@example.invalid', ...make);
    git(ws, 'push', '-q', 'origin', 'claude/notes');
    work('A note.');
    const r = push();
    expect(r.status, r.out).toBe(0);
    expect(onOrigin('claude/notes')).toContain('A note.');
    expect(await hook('session-start')).toContain('pushed to the branch claude/notes, not to main');
  }, T);

  test('what main has already, such as its allow-list, does not stop a new branch', () => {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    const seed = join(root, 'seed');
    writeFileSync(join(seed, '.gbrain-scan-allow'), 'docs/example.md:1:generic\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-qm', 'allow');
    git(seed, 'push', '-q', origin, 'main');
    git(ws, 'pull', '-q');
    git(ws, 'switch', '-q', '-c', 'claude/notes');
    work('A note.');
    const r = push();
    expect(r.status, r.out).toBe(0);
    expect(onOrigin('claude/notes')).toContain('A note.');
  }, T);

  test('after a push that failed nothing says that the work is pushed, and after one to main nothing says that main lacks it', async () => {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    await attach();
    git(ws, 'add', '-A');
    git(ws, 'commit', '-q', '--allow-empty', '-m', 'attached');
    git(ws, 'push', '-q', 'origin', 'main');
    git(ws, 'switch', '-q', '-c', 'claude/notes');
    const refuse = join(origin, 'hooks', 'pre-receive');
    mkdirSync(join(origin, 'hooks'), { recursive: true });
    writeFileSync(refuse, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    work('A note.');
    expect(push().status).toBe(1);
    expect(await hook('session-start')).not.toContain('is pushed to');
    expect(await hook('user-prompt')).toContain('FAILING');
    rmSync(refuse);
    expect(push().status).toBe(0);
    expect(await hook('session-start')).toContain('pushed to the branch claude/notes, not to main');
    git(ws, 'commit', '-q', '--allow-empty', '-m', 'not pushed yet');
    expect(await hook('session-start')).not.toContain('is pushed to');
    git(ws, 'reset', '-q', '--soft', 'HEAD~1');
    expect(push('--branch', 'main').status).toBe(0);
    expect(onOrigin('main')).toContain('A note.');
    expect(await hook('session-start')).not.toContain('is pushed to');
  }, T);
});

for (const [name, from, committed] of [['main, and a draft is committed on a new one', 'main', true], ['a published branch, and a draft is written on a new one', 'notes', false]] as const) {
  test(`another branch is checked out during a push of ${name}: the draft goes nowhere`, async () => {
    if (from !== 'main') { git(ws, 'switch', '-q', '-c', from); git(ws, 'push', '-q', '-u', 'origin', from); }
    const began = join(root, 'began'), slow = join(root, 'slow.sh');
    writeFileSync(slow, `#!/bin/sh\ntouch '${began}'\nsleep 4\nexec git-upload-pack "$@"\n`);
    chmodSync(slow, 0o755);
    git(ws, 'config', 'remote.origin.uploadpack', slow);
    work('Finished.');
    const done = new Promise<number | null>(settle => spawn(process.execPath, [CLI, 'sources', 'push', '--path', ws], { cwd: ws, env: process.env, stdio: 'ignore' }).on('close', settle));
    while (!existsSync(began)) await Bun.sleep(20);
    git(ws, 'switch', '-q', '-c', 'try-new-layout');
    work('Half a draft.');
    if (committed) git(ws, 'commit', '-qam', 'draft');
    await done;
    for (const branch of branches()) expect(onOrigin(branch)).not.toContain('Half a draft.');
    expect(branches()).not.toContain('try-new-layout');
    expect(readFileSync(join(ws, 'MEMORY.md'), 'utf8')).toContain('Half a draft.');
    if (!committed) expect(git(ws, 'log', '--format=%s', 'try-new-layout')).not.toContain('workspace push');
  }, T);
}

test('the command for one draft does not publish another one that is checked out by then', () => {
  git(ws, 'switch', '-q', '-c', 'draft-one');
  work('First draft.');
  git(ws, 'commit', '-qam', 'one');
  git(ws, 'switch', '-q', '-c', 'draft-two', 'main');
  work('Second draft.');
  const r = push('--branch', 'draft-one');
  expect(r.status, r.out).toBe(1);
  expect(r.out).toContain('branch draft-two is checked out, not draft-one');
  nothingHappened('Second draft.');
  git(ws, 'commit', '-qam', 'two');
  git(ws, 'switch', '-q', 'draft-one');
  expect(push('--branch', 'draft-one').status).toBe(0);
  expect(onOrigin('draft-one')).toContain('First draft.');
}, T);

test('a tag with the name of the branch stops nothing', () => {
  for (const branch of ['main', 'spring']) {
    if (branch !== 'main') git(ws, 'switch', '-q', '-c', branch);
    git(ws, 'tag', branch);
    work(`On ${branch}.`);
    const r = push(...(branch === 'main' ? [] : ['--branch', branch]));
    expect(r.status, r.out).toBe(0);
    expect(git(origin, 'show', `refs/heads/${branch}:MEMORY.md`)).toContain(`On ${branch}.`);
  }
  expect(branches().map(name => name.replace(/^heads\//, '')).sort()).toEqual(['main', 'spring']);
}, T);

test('the command in the next prompt keeps the letters of the folder and the branch', async () => {
  ws = join(root, 'Zoë', 'workspace');
  mkdirSync(join(root, 'Zoë'));
  git(root, 'clone', '-q', origin, ws);
  git(ws, 'switch', '-q', '-c', 'città');
  work('Half a draft.');
  expect(push().status).toBe(1);
  expect(await hook('user-prompt')).toContain(`gbrain sources push --path '${ws}' --branch 'città'`);
}, T);

describe('when origin cannot be reached', () => {
  const away = () => git(ws, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
  const back = () => git(ws, 'remote', 'set-url', 'origin', origin);

  test('a published branch of a shallow clone is not called unpublished', () => {
    ws = join(root, 'shallow');
    git(root, 'clone', '-q', '--depth', '1', `file://${origin}`, ws);
    git(ws, 'switch', '-q', '-c', 'notes');
    work('First.');
    expect(push('--branch', 'notes').status).toBe(0);
    work('Second.');
    away();
    const r = push();
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('push_branch_unpublished');
    back();
    expect(push().status).toBe(0);
    expect(onOrigin('notes')).toContain('Second.');
  }, T);

  test('a branch nobody published is not called so either, and nothing is committed', () => {
    git(ws, 'switch', '-q', '-c', 'notes');
    work('Half a draft.');
    away();
    const r = push();
    expect(r.status).toBe(1);
    expect(r.out).toContain('origin did not answer, so it is not known whether it has branch notes');
    nothingHappened('Half a draft.');
  }, T);

  test("somebody else's branch of the same name gets nothing once origin is back", () => {
    git(ws, 'push', '-q', 'origin', 'main:refs/heads/notes');
    git(ws, 'fetch', '-q');
    git(ws, 'switch', '-q', '--no-track', '-c', 'notes');
    work('Half a draft.');
    away();
    const gone = push();
    expect([gone.status, gone.out]).toEqual([1, expect.stringContaining('origin did not answer')]);
    back();
    const r = push();
    expect([r.status, r.out]).toEqual([1, expect.stringContaining('push_branch_unpublished')]);
    expect([onOrigin('notes'), onOrigin('main')].join()).not.toContain('Half a draft.');
    expect(git(ws, 'status', '--porcelain')).toBe('M MEMORY.md');
  }, T);

  test('nor from a folder that never fetched from origin, in a cloud session either', () => {
    git(ws, 'push', '-q', 'origin', `${git(ws, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'theirs')}:refs/heads/notes`);
    git(ws, 'switch', '-q', '--no-track', '-c', 'notes');
    for (const ref of git(ws, 'for-each-ref', '--format=%(refname)', 'refs/remotes').split('\n').filter(Boolean)) git(ws, 'update-ref', '--no-deref', '-d', ref);
    process.env.CLAUDE_CODE_REMOTE = 'true';
    work('Half a draft.');
    away();
    expect(push().status).toBe(1);
    back();
    const r = push();
    expect([r.status, r.out]).toEqual([1, expect.stringContaining('push_branch_unpublished')]);
    expect([onOrigin('notes'), onOrigin('main')].join()).not.toContain('Half a draft.');
  }, T);

  test('a publish whose answer got lost counts: later pushes go there', () => {
    git(ws, 'switch', '-q', '-c', 'notes', 'origin/main');
    const hook = join(origin, 'hooks', 'reference-transaction');
    mkdirSync(join(origin, 'hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\n[ "$1" = committed ] && kill -9 $PPID\nexit 0\n', { mode: 0o755 });
    work('First.');
    expect(push('--branch', 'notes').status).toBe(1);
    rmSync(hook);
    expect(onOrigin('notes')).toContain('First.');
    work('Second.');
    const r = push();
    expect(r.status, r.out).toBe(0);
    expect(onOrigin('notes')).toContain('Second.');
  }, T);
});

describe('something else happens in the folder while origin is asked', () => {
  /** Runs `during` inside the nth call that reads from origin. */
  const atCall = (nth: number, during: string) => {
    const script = join(root, 'upload-pack.sh'), count = join(root, 'calls');
    writeFileSync(script, `#!/bin/sh\necho x >> '${count}'\nif [ $(wc -l < '${count}') -eq ${nth} ]; then (unset GIT_DIR GIT_PROTOCOL; cd '${ws}' && ${during}) >/dev/null 2>&1; fi\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
    git(ws, 'config', 'remote.origin.uploadpack', script);
  };
  const draft = () => {
    git(ws, 'switch', '-q', '-c', 'notes');
    work('Half a draft.');
    git(ws, 'commit', '-qam', 'draft');
    git(ws, 'push', '-q', '-u', 'origin', 'notes');
  };

  for (const [name, command, nth] of [['push', 'push', 2], ['pull', 'pull', 1]] as const) test(`a ${name} for one branch does not move another one that is checked out meanwhile`, () => {
    draft();
    atCall(nth, 'git switch -q main');
    cli(['sources', command, '--path', ws]);
    expect(git(ws, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(git(ws, 'rev-parse', 'main')).toBe(tip);
  }, T);

  test('a merge that stops on a conflict stays open, and nothing of it is pushed', () => {
    draft();
    git(ws, 'switch', '-q', 'main');
    work('Something else.');
    git(ws, 'commit', '-qam', 'else');
    git(ws, 'switch', '-q', 'notes');
    atCall(1, 'git -c user.name=E -c user.email=e@example.invalid merge main');
    expect(push().status).toBe(1);
    expect(existsSync(join(ws, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(onOrigin('notes')).not.toContain('<<<<<<<');
  }, T);

  test('the command for a draft that is not checked out publishes nothing when origin does not answer', () => {
    git(ws, 'switch', '-q', '-c', 'try');
    work('Half a draft.');
    git(ws, 'commit', '-qam', 'draft');
    git(ws, 'switch', '-q', 'main');
    work('For main.');
    atCall(0, 'true');
    writeFileSync(join(root, 'upload-pack.sh'), `#!/bin/sh\n[ -e '${root}/once' ] || { touch '${root}/once'; exit 1; }\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
    const r = push('--branch', 'try');
    expect([r.status, branches()]).toEqual([1, ['main']]);
  }, T);
});

test('without a remote the work is committed here, as before', () => {
  git(ws, 'remote', 'remove', 'origin');
  work('A note.');
  const r = push();
  expect([r.status, r.out]).toEqual([1, expect.stringContaining('no origin remote configured')]);
  expect(git(ws, 'show', 'HEAD:MEMORY.md')).toContain('A note.');
}, T);

test('no alarm without work: not for a new branch nothing was done on, and none that stays after the draft is gone', async () => {
  await attach();
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '--allow-empty', '-m', 'attached');
  expect(push().status).toBe(0);
  git(ws, 'switch', '-q', '-c', 'try-new-layout');
  expect(push().status).toBe(1);
  expect(await hook('user-prompt')).not.toContain('NOT on GitHub');
  work('Half a draft.');
  expect(push().status).toBe(1);
  git(ws, 'restore', '.');
  git(ws, 'switch', '-q', 'main');
  git(ws, 'branch', '-q', '-D', 'try-new-layout');
  expect(await hook('user-prompt')).not.toContain('NOT on GitHub');
}, T);
