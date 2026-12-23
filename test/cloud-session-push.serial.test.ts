/**
 * #13412: a cloud sandbox session starts on an empty machine, so the install receipt that lets a hook push the workspace is
 * gone. The session must say so and name the command, the push must work once that has run, and it must go only to the
 * repository that was attached.
 *
 * Real git, a local bare origin, the real CLI for the push child. Serial: mutates HOME, GBRAIN_HOME and the sandbox signals.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runBootstrap } from '../src/commands/bootstrap.ts';
import { runHook } from '../src/commands/hook.ts';
import { writeManifest, writeReceipt } from '../src/core/bootstrap/format.ts';
import { createPrivateRepo, type RepoReceipt } from '../src/core/bootstrap/repo.ts';
import { probeOriginVisibility } from '../src/core/bootstrap/status.ts';
import { isCwdDotenvProtectedKey, quarantineCwdDotenv } from '../src/core/env-trust.ts';
import { defaultRunner, parseGithubOwnerRepo, verifyRepoVisibility, writeVisibilityCache, type ExecRunner } from '../src/core/repo-visibility.ts';
import { verifyRemotePrivacy, workspacePush } from '../src/core/workspace-push.ts';

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const GIT = Bun.which('git')!;
const T = 60_000;
const ENV = ['HOME', 'GBRAIN_HOME', 'PATH', 'CLAUDE_CODE_REMOTE', 'CLAUDE_CODE_REMOTE_SESSION_ID', 'GH_TOKEN', 'GITHUB_TOKEN', 'HTTPS_PROXY', 'https_proxy',
  'GBRAIN_STOP_PUSH', 'GBRAIN_STOP_PUSH_DEBOUNCE_MIN', 'GBRAIN_HOOKS', 'GBRAIN_HOOK_LANE', 'GBRAIN_ALLOW_UNVERIFIED_REMOTE'] as const;

let saved: Record<string, string | undefined>;
let root: string;
let origin: string;
let ws: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Example Writer', '-c', 'user.email=writer@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe', env: process.env }).trim();
const originMemory = () => git(origin, 'show', 'main:MEMORY.md');

/** Every session gets an empty home and a fresh clone, as a reclaimed sandbox does. */
function newMachine(name: string): void {
  const home = join(root, name);
  mkdirSync(home);
  process.env.HOME = process.env.GBRAIN_HOME = home;
  ws = join(root, `${name}-workspace`);
  git(root, 'clone', '-q', origin, ws);
}

async function bootstrap(...args: string[]): Promise<{ code: number; out: string }> {
  const log = console.log;
  const err = console.error;
  let out = '';
  console.log = console.error = (...a: unknown[]) => { out += a.join(' ') + '\n'; };
  try { return { code: await runBootstrap(args), out }; } finally { console.log = log; console.error = err; }
}
const attach = () => bootstrap('attach', '--workspace', ws);

async function hook(event: string, cwd = ws, extra: Record<string, unknown> = {}): Promise<{ out: string; pushed: string[] }> {
  let out = '';
  const pushed: string[] = [];
  await runHook([event], { write: (t: string) => { out += t; }, spawnPush: (dir: string) => { pushed.push(dir); }, stdin: JSON.stringify({ session_id: 'example', cwd, ...extra }), cwd });
  return { out, pushed };
}
const sessionStart = (cwd = ws) => hook('session-start', cwd, { source: 'startup' });
const prompt = (cwd = ws) => hook('user-prompt', cwd, { prompt: 'hello' });
/** Only git and a stand-in `gh` are on PATH. */
function fakeGh(script: string): void {
  process.env.PATH = join(root, 'no-programs');
  mkdirSync(process.env.PATH);
  symlinkSync(GIT, join(process.env.PATH, 'git'));
  writeFileSync(join(process.env.PATH, 'gh'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}
const work = (text = 'The demo moved to Thursday.') => writeFileSync(join(ws, 'MEMORY.md'), `# Memory\n\n${text}\n`);

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
  for (const key of ENV) if (key !== 'PATH') delete process.env[key];
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gb-cloud-push-')));
  process.env.HOME = root;
  process.env.CLAUDE_CODE_REMOTE = 'true';
  origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  mkdirSync(seed);
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(seed, 'init', '-q', '-b', 'main');
  writeManifest(seed, { format_version: 1, initialized: true, agent_name: 'example-agent', created_by: 'example', created_at: '2026-01-01T00:00:00.000Z', source_id: 'workspace' });
  writeFileSync(join(seed, 'MEMORY.md'), '# Memory\n');
  mkdirSync(join(seed, 'notes'));
  writeFileSync(join(seed, 'notes', 'a.md'), 'a\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'init');
  git(seed, 'push', '-q', origin, 'main');
  newMachine('one');
});
afterEach(() => {
  for (const key of ENV) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  rmSync(root, { recursive: true, force: true });
});

describe('a new session', () => {
  test('on every new machine: nothing is pushed and the session says what to run; after that, it pushes', async () => {
    for (const machine of ['two', 'three']) {
      newMachine(machine);
      expect((await sessionStart()).out).toContain(`gbrain bootstrap attach --workspace ${ws}`);
      work();
      const first = await prompt();
      expect(JSON.parse(first.out).systemMessage).toContain(`gbrain bootstrap attach --workspace ${ws}`);
      expect((await prompt()).out).not.toContain('bootstrap attach');
      expect((await hook('stop')).pushed).toEqual([]);
      expect((await hook('session-end')).pushed).toEqual([]);
      expect((await attach()).code).toBe(0);
      expect((await sessionStart()).out).not.toContain('does not push');
      expect((await hook('stop', join(ws, 'notes'))).pushed).toEqual([ws]);
      expect((await prompt()).out).not.toContain('does not push');
    }
  }, T);

  test('a receipt for another workspace does not count', async () => {
    const other = join(root, 'other-workspace');
    git(root, 'clone', '-q', origin, other);
    await bootstrap('attach', '--workspace', other);
    work();
    expect((await hook('stop')).pushed).toEqual([]);
    expect((await sessionStart()).out).toContain(`gbrain bootstrap attach --workspace ${ws}`);
  }, T);

  test('end to end with no brain on the machine: the real stop hook\'s own push reaches the origin', async () => {
    await attach();
    work('Banked without a brain.');
    const r = spawnSync(process.execPath, [CLI, 'hook', 'stop'], {
      encoding: 'utf8', cwd: ws, input: JSON.stringify({ session_id: 'example', cwd: ws }),
      env: { ...process.env, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_ALLOW_UNVERIFIED_REMOTE: '1', GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' },
    });
    expect(r.status).toBe(0);
    const until = Date.now() + 45_000;
    while (!originMemory().includes('Banked without a brain.') && Date.now() < until) await Bun.sleep(100);
    expect(originMemory()).toContain('Banked without a brain.');
  }, T);
});

describe('the push goes only to the repository that was attached', () => {
  const settings: Array<[string, (elsewhere: string) => void]> = [
    ['another push URL beside the right one', (elsewhere) => {
      git(ws, 'config', '--add', 'remote.origin.pushurl', elsewhere);
      git(ws, 'config', '--add', 'remote.origin.pushurl', origin);
    }],
    ['a rule that rewrites the address for pushes', (elsewhere) => { git(ws, 'config', `url.${elsewhere}.pushInsteadOf`, origin); }],
  ];
  for (const [name, set] of settings) {
    test(`${name}: nothing is pushed, and the session says why`, async () => {
      await attach();
      const elsewhere = join(root, 'elsewhere.git');
      git(root, 'init', '-q', '--bare', elsewhere);
      set(elsewhere);
      work();
      expect((await hook('stop')).pushed).toEqual([]);
      expect((await sessionStart()).out).toContain(`git -C ${ws} remote get-url --push --all origin`);
    }, T);

    test(`${name}: the private-repository check covers it`, async () => {
      const [mine, theirs] = ['https://github.com/alice-example/private-notes', 'https://github.com/example/public-notes'];
      git(ws, 'remote', 'set-url', 'origin', mine);
      origin = mine;
      writeVisibilityCache(mine, { verdict: 'private', via: 'rest', detail: '', rungs: [] });
      expect((await verifyRemotePrivacy(ws)).verdict).toBe('private');
      set(theirs);
      fakeGh('echo false');
      expect((await verifyRemotePrivacy(ws)).verdict).toBe('not_private');
    }, T);
  }

  test('control: the same repository over https and ssh is one address', async () => {
    const mine = 'https://github.com/alice-example/private-notes';
    git(ws, 'remote', 'set-url', 'origin', mine);
    await attach();
    git(ws, 'config', 'url.git@github.com:.pushInsteadOf', 'https://github.com/');
    work();
    expect((await hook('stop')).pushed).toEqual([ws]);
  }, T);

  test('every address of origin counts, whatever the answer for the one before it', async () => {
    git(ws, 'config', '--add', 'remote.origin.pushurl', origin);
    git(ws, 'config', '--add', 'remote.origin.pushurl', 'https://github.com/example/public-notes');
    fakeGh('echo false');
    work('Private work.');
    expect((await verifyRemotePrivacy(ws)).verdict).toBe('not_private');
    expect((await workspacePush({ dir: ws, allowUnverifiedRemote: true })).status).toBe('refused_visibility');
    expect(originMemory()).not.toContain('Private work.');
  }, T);

  for (const [name, set] of settings) {
    test(`${name}: gbrain bootstrap repo stops too`, async () => {
      const mine = 'https://github.com/alice-example/private-notes';
      const elsewhere = join(root, 'elsewhere.git');
      git(root, 'init', '-q', '--bare', elsewhere);
      git(ws, 'remote', 'set-url', 'origin', mine);
      origin = mine;
      set(elsewhere);
      mkdirSync(join(process.env.GBRAIN_HOME!, 'bootstrap'), { recursive: true });
      writeReceipt(process.env.GBRAIN_HOME!, { receipt_version: 1, workspace_dir: ws, source_id: 'workspace', agent_name: 'example-agent', created_at: '2026-01-01T00:00:00.000Z',
        created_by: 'example', brain_created_by_bootstrap: false, created_paths: [], registrations: [], repo_url: mine } as RepoReceipt);
      const pushes: string[][] = [];
      const runner: ExecRunner = async (argv) => {
        const line = argv.join(' ');
        if (argv[0] === 'gh') return { code: 0, stderr: '', stdout: line.includes('api user') ? '{"login":"alice-example","id":1}' : line.includes('.private') ? 'true' : 'gh version 2.97.0 (2026-07-31)' };
        if (argv.includes('ls-remote')) return { code: 0, stdout: '', stderr: '' };
        if (argv.includes('push')) { pushes.push(argv); return { code: 0, stdout: '', stderr: '' }; }
        return defaultRunner(argv);
      };
      await expect(createPrivateRepo(ws, { runner, gbrainHomeDir: process.env.GBRAIN_HOME!, scanHistory: () => null })).rejects.toThrow(elsewhere);
      expect(pushes).toEqual([]);
    }, T);
  }

  test('gh is asked about github.com', async () => {
    const asked = join(root, 'asked');
    fakeGh(`echo "$*" >> ${asked}; echo false`);
    const url = 'https://github.com/example/public-notes';
    expect((await verifyRepoVisibility({ originUrl: url })).verdict).toBe('public');
    expect(probeOriginVisibility(url).verdict).toBe('public');
    const lines = readFileSync(asked, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toContain('--hostname github.com');
  }, T);

  test('every spelling git accepts for a github.com repository is recognized, and nothing else', () => {
    for (const url of ['https://GitHub.com/a/b', 'https://github.com:443/a/b.git', 'https://x@github.com/a/b', 'https://x:y@github.com/a/b', 'http://github.com/a/b', 'https://www.github.com/a/b',
      'git@GITHUB.COM:a/b.git', 'git@github.com:/a/b', 'ssh://git@github.com:22/a/b', 'ssh://github.com/a/b', 'ssh://git@ssh.github.com:443/a/b.git', 'git@github.com.:a/b',
      'git+ssh://git@github.com/a/b', 'ssh+git://git@github.com/a/b', 'https::https://github.com/a/b']) {
      expect([url, parseGithubOwnerRepo(url)]).toEqual([url, { owner: 'a', repo: 'b' }]);
    }
    for (const url of ['https://github.com@example.com/a/b', 'https://example.com/@github.com/a/b', 'https://example.com?@github.com/a/b', 'https://example.com#@github.com/a/b', 'https://github.com.example.com/a/b',
      'example.com:x@github.com:a/b', 'git@example.com:github.com/a/b', '/srv/git@github.com:a/b', 'github.com/a/b',
      'git@github.com/a/b', 'x@github.com/a/b', 'git@ssh.github.com/a/b', 'git@github.com:22/a/b', 'https://github.com/a/b?c', 'https://github.com/a/b#c', 'ext::https://github.com/a/b', 'git+ssh+git://git@github.com/a/b']) {
      expect([url, parseGithubOwnerRepo(url)]).toEqual([url, null]);
    }
  });

  test('the sandbox marker is not read from a .env file; a token of its own still works', () => {
    writeFileSync(join(root, '.env'), 'GH_TOKEN=proxy-injected\nGITHUB_TOKEN=proxy-injected\n');
    const planted: Record<string, string | undefined> = { GH_TOKEN: 'proxy-injected', GITHUB_TOKEN: 'proxy-injected' };
    expect(quarantineCwdDotenv(planted, root, { warn: () => {} })).toEqual(['GH_TOKEN', 'GITHUB_TOKEN']);
    expect(planted).toEqual({});
    const own = { GH_TOKEN: 'example', GITHUB_TOKEN: 'example' };
    expect(quarantineCwdDotenv(own, root, { warn: () => {} })).toEqual([]);
  });

  test("the settings of gh are not read from a .env file", () => {
    for (const key of ['GH_PAGER', 'GH_FORCE_TTY', 'GH_CONFIG_DIR', 'GH_HOST']) expect([key, isCwdDotenvProtectedKey(key)]).toEqual([key, true]);
  });
});

describe('attached, but still not pushing', () => {
  test('an origin that changed: names the command that restores it', async () => {
    await attach();
    git(ws, 'remote', 'set-url', 'origin', join(root, 'elsewhere.git'));
    work();
    const { out } = await sessionStart();
    expect(out).toContain(`git -C ${ws} remote set-url origin ${origin}`);
    expect(out).not.toContain('gbrain bootstrap repo');
    expect((await hook('stop')).pushed).toEqual([]);
  }, T);

  for (const [name, attached, shown] of [
    ['a GitHub address', 'https://example-login@github.com/alice-example/private-notes.git', 'set-url origin https://github.com/alice-example/private-notes`'],
    ['a GitHub address with a password', 'https://alice:example-login@github.com/alice-example/private-notes.git', 'set-url origin https://github.com/alice-example/private-notes`'],
    ['another host', 'https://alice:example-login@git.example/alice-example/private-notes.git', 'set-url origin <URL of the repository it was attached to>`'],
    ['control: SSH, where the user is no secret', 'ssh://git@github.com/alice-example/private-notes.git', 'set-url origin ssh://git@github.com/alice-example/private-notes.git`'],
  ] as const) {
    test(`the login in the saved address is not shown: ${name}`, async () => {
      git(ws, 'remote', 'set-url', 'origin', attached);
      await attach();
      git(ws, 'remote', 'set-url', 'origin', join(root, 'elsewhere.git'));
      const said = [(await sessionStart()).out, (await prompt()).out];
      expect(said.join('\n')).toContain(shown);
      expect(said.join('\n')).not.toContain('example-login');
      const announced = join(process.env.GBRAIN_HOME!, 'bootstrap', 'push-off.announced');
      if (existsSync(announced)) expect(readFileSync(announced, 'utf8')).not.toContain('example-login');
    }, T);
  }

  test('no origin when attached: names the remote to add', async () => {
    git(ws, 'remote', 'remove', 'origin');
    await attach();
    expect((await sessionStart()).out).toContain(`git -C ${ws} remote add origin`);
  }, T);

  test('per-turn pushes switched off: says so once, at session start', async () => {
    await attach();
    process.env.GBRAIN_STOP_PUSH = '0';
    expect((await sessionStart()).out).toContain('GBRAIN_STOP_PUSH');
    expect((await prompt()).out).not.toContain('GBRAIN_STOP_PUSH');
  }, T);
});

describe('controls', () => {
  test('attached: pushes, and no line', async () => {
    await attach();
    expect((await sessionStart()).out).not.toContain('does not push');
    work();
    expect((await hook('stop')).pushed).toEqual([ws]);
    expect((await prompt()).out).not.toContain('does not push');
  }, T);

  test("another repository, and the same clone on the user's own computer, get no line", async () => {
    const other = join(root, 'plain');
    mkdirSync(other);
    git(other, 'init', '-q');
    expect((await sessionStart(other)).out).not.toContain('bootstrap attach');
    delete process.env.CLAUDE_CODE_REMOTE;
    expect((await sessionStart()).out).not.toContain('bootstrap attach');
    work();
    expect((await hook('stop')).pushed).toEqual([]);
  }, T);
});

test('#13492: the push the stop hook starts works while a session\'s serve holds the local brain, and a failed one is shown', async () => {
  delete process.env.CLAUDE_CODE_REMOTE;
  const env = { ...process.env, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_ALLOW_UNVERIFIED_REMOTE: '1', GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' };
  const cli = (args: string[], input?: string) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ws, env, input });
  expect(cli(['init', '--pglite', '--no-embedding']).status).toBe(0);
  await attach();
  const serve = spawn(process.execPath, [CLI, 'serve'], { cwd: root, env, stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    const answered = new Promise((ready) => serve.stdout.once('data', ready));
    serve.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'example', version: '1' } } })}\n`);
    await answered;
    expect(cli(['sources', 'list']).status).not.toBe(0); // control: the brain really is held
    work('Banked beside a serve.');
    expect(cli(['hook', 'stop'], JSON.stringify({ session_id: 'example', cwd: ws })).status).toBe(0);
    const until = Date.now() + 45_000;
    while (!originMemory().includes('Banked beside a serve.') && Date.now() < until) await Bun.sleep(100);
    expect(originMemory()).toContain('Banked beside a serve.');
    git(ws, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
    work('Not banked.');
    expect(cli(['sources', 'push', '--path', ws]).status).toBe(1);
    expect((await prompt()).out).toContain('nothing pushed');
  } finally {
    serve.kill('SIGKILL');
  }
}, 180_000);
