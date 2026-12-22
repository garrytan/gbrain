/**
 * #13412: a cloud sandbox session starts on an empty machine, so the install receipt that lets a hook push the workspace is
 * gone. Pushes must resume when the person's own environment carries a permission for this repository and this GitHub user,
 * must not resume for any other repository or person, and the session must say so whenever its work is not pushed.
 *
 * Real git, a local bare origin, the real CLI for the push child. `gh` is a stub that answers like the session's GitHub
 * proxy: it names the person only for the `proxy-injected` placeholder. Serial: mutates HOME, GBRAIN_HOME, PATH and the
 * sandbox signals.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runBootstrap } from '../src/commands/bootstrap.ts';
import { runHook } from '../src/commands/hook.ts';
import { writeManifest } from '../src/core/bootstrap/format.ts';

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const T = 60_000;
const ENV = ['HOME', 'GBRAIN_HOME', 'PATH', 'CLAUDE_CODE_REMOTE', 'CLAUDE_CODE_REMOTE_SESSION_ID', 'GH_TOKEN', 'GITHUB_TOKEN', 'HTTPS_PROXY', 'https_proxy',
  'GBRAIN_STOP_PUSH', 'GBRAIN_STOP_PUSH_DEBOUNCE_MIN', 'GBRAIN_HOOKS', 'GBRAIN_HOOK_LANE', 'GBRAIN_ALLOW_UNVERIFIED_REMOTE', 'STUB_LOGIN'] as const;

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
const allow = (repo: string, user: string) => bootstrap('cloud-allow-push', repo, '--user', user);

async function hook(event: string, cwd = ws, extra: Record<string, unknown> = {}): Promise<{ out: string; pushed: string[] }> {
  let out = '';
  const pushed: string[] = [];
  await runHook([event], { write: (t: string) => { out += t; }, spawnPush: (dir: string) => { pushed.push(dir); }, stdin: JSON.stringify({ session_id: 'example', cwd, ...extra }), cwd });
  return { out, pushed };
}
const sessionStart = (cwd = ws) => hook('session-start', cwd, { source: 'startup' });
const prompt = (cwd = ws) => hook('user-prompt', cwd, { prompt: 'hello' });
const work = (text = 'The demo moved to Thursday.') => writeFileSync(join(ws, 'MEMORY.md'), `# Memory\n\n${text}\n`);

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
  for (const key of ENV) if (key !== 'PATH') delete process.env[key];
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gb-cloud-push-')));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
[ "$1 $2" = "api user" ] && [ "$GH_TOKEN" = proxy-injected ] && [ -n "$STUB_LOGIN" ] && { printf '{"login":"%s","id":7}\\n' "$STUB_LOGIN"; exit 0; }
echo 'gh: HTTP 403' >&2; exit 1
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.HOME = root;
  process.env.CLAUDE_CODE_REMOTE = 'true';
  process.env.STUB_LOGIN = 'alice-example';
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

describe('a new session in an environment set up before', () => {
  test('attach prints the line, and with it the next machine pushes without anyone running attach', async () => {
    const { out } = await bootstrap('attach', '--workspace', ws);
    const line = out.split('\n').map((l) => l.trim()).find((l) => l.startsWith('gbrain bootstrap cloud-allow-push'));
    expect(line).toBe(`gbrain bootstrap cloud-allow-push ${origin} --user alice-example || true`);

    newMachine('two');
    expect((await allow(origin, 'alice-example')).code).toBe(0);
    expect((await sessionStart()).out).not.toContain('gbrain bootstrap attach');
    work();
    expect((await hook('stop')).pushed).toEqual([ws]);
    expect((await prompt()).out).not.toContain('gbrain bootstrap attach');
  }, T);

  test('the stop hook alone picks the permission up, from a subfolder too', async () => {
    await allow(origin, 'Alice-Example');
    work();
    expect((await hook('stop', join(ws, 'notes'))).pushed).toEqual([ws]);
  }, T);

  test('end to end with no brain on the machine: the real stop hook\'s own push reaches the origin', async () => {
    await allow(origin, 'alice-example');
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

describe('permission is for one repository and one person', () => {
  const cases: Array<[string, () => Promise<unknown>]> = [
    ['no permission', async () => {}],
    ['another repository', () => allow(join(root, 'other.git'), 'alice-example')],
    ['another person, as in a shared environment', () => allow(origin, 'bob-example')],
    ['the person cannot be confirmed', async () => { delete process.env.STUB_LOGIN; await allow(origin, 'alice-example'); }],
    ['a permission committed to the repository', async () => {
      mkdirSync(join(ws, '.gbrain', 'bootstrap'), { recursive: true });
      writeFileSync(join(ws, '.gbrain', 'bootstrap', 'cloud-push.json'), JSON.stringify([{ repo: origin, user: 'alice-example' }]));
    }],
  ];
  for (const [name, given] of cases) {
    test(`${name}: nothing is pushed, and the session says what to run`, async () => {
      await given();
      expect((await sessionStart()).out).toContain(`gbrain bootstrap attach --workspace ${ws}`);
      work();
      const first = await prompt();
      expect(JSON.parse(first.out).systemMessage).toContain(`gbrain bootstrap attach --workspace ${ws}`);
      expect((await prompt()).out).not.toContain('bootstrap attach');
      expect((await hook('stop')).pushed).toEqual([]);
      expect((await hook('session-end')).pushed).toEqual([]);
      expect(existsSync(join(process.env.GBRAIN_HOME!, '.gbrain', 'bootstrap', 'receipt.json'))).toBe(false);
    }, T);
  }

  test("a token the environment sets for everyone does not name the session's person", async () => {
    process.env.GH_TOKEN = 'example-shared-value';
    process.env.STUB_LOGIN = 'bob-example';
    await allow(origin, 'alice-example');
    work();
    expect((await hook('stop')).pushed).toEqual([]);
  }, T);

  test('a permission never replaces a receipt for another workspace', async () => {
    const other = join(root, 'other-workspace');
    git(root, 'clone', '-q', origin, other);
    await bootstrap('attach', '--workspace', other);
    await allow(origin, 'alice-example');
    work();
    expect((await hook('stop')).pushed).toEqual([]);
    expect((await sessionStart()).out).toContain(`gbrain bootstrap attach --workspace ${ws}`);
  }, T);

  test('attach says every session needs it when the person cannot be confirmed', async () => {
    delete process.env.STUB_LOGIN;
    const { out } = await bootstrap('attach', '--workspace', ws);
    expect(out).not.toContain('cloud-allow-push');
    expect(out).toContain('at the start of every cloud session');
  }, T);

  test('attach never prints credentials from the origin', async () => {
    git(ws, 'remote', 'set-url', 'origin', 'https://example:example-credential@git.example.invalid/a.git');
    const { out } = await bootstrap('attach', '--workspace', ws);
    expect(out).not.toContain('example-credential');
    expect(out).toContain('at the start of every cloud session');
  }, T);

  test('cloud-allow-push refuses a missing repository or person', async () => {
    expect((await bootstrap('cloud-allow-push', origin)).code).toBe(2);
    expect((await bootstrap('cloud-allow-push', '--user', 'alice-example')).code).toBe(2);
    expect((await bootstrap('cloud-allow-push', origin, '--user', 'not a login')).code).toBe(2);
  });
});

describe('attached, but still not pushing', () => {
  test('an origin that changed: names the command that restores it', async () => {
    await bootstrap('attach', '--workspace', ws);
    git(ws, 'remote', 'set-url', 'origin', join(root, 'elsewhere.git'));
    work();
    const { out } = await sessionStart();
    expect(out).toContain(`git -C ${ws} remote set-url origin ${origin}`);
    expect(out).not.toContain('gbrain bootstrap repo');
    expect((await hook('stop')).pushed).toEqual([]);
  }, T);

  test('no origin when attached: names the remote to add', async () => {
    git(ws, 'remote', 'remove', 'origin');
    await bootstrap('attach', '--workspace', ws);
    expect((await sessionStart()).out).toContain(`git -C ${ws} remote add origin`);
  }, T);

  test('per-turn pushes switched off: says so once, at session start', async () => {
    await bootstrap('attach', '--workspace', ws);
    process.env.GBRAIN_STOP_PUSH = '0';
    expect((await sessionStart()).out).toContain('GBRAIN_STOP_PUSH');
    expect((await prompt()).out).not.toContain('GBRAIN_STOP_PUSH');
  }, T);
});

describe('controls', () => {
  test('attached: pushes, and no line', async () => {
    await bootstrap('attach', '--workspace', ws);
    expect((await sessionStart()).out).not.toContain('does not push');
    work();
    expect((await hook('stop')).pushed).toEqual([ws]);
    expect((await prompt()).out).not.toContain('does not push');
  }, T);

  test("another repository, and the same clone on the user's own computer, get no line and use no permission", async () => {
    const other = join(root, 'plain');
    mkdirSync(other);
    git(other, 'init', '-q');
    expect((await sessionStart(other)).out).not.toContain('bootstrap attach');
    delete process.env.CLAUDE_CODE_REMOTE;
    await allow(origin, 'alice-example');
    expect((await sessionStart()).out).not.toContain('bootstrap attach');
    work();
    expect((await hook('stop')).pushed).toEqual([]);
    expect(readFileSync(join(process.env.GBRAIN_HOME!, '.gbrain', 'bootstrap', 'cloud-push.json'), 'utf8')).toContain('alice-example');
  }, T);
});
