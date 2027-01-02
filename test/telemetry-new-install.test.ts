/**
 * Usage counts on for really new installs only (docs/guides/telemetry.md), through
 * the real CLI. Every run points at a loopback stand-in with the live address
 * blocked in code; the default itself ships off, so tests switch it on with a
 * seam that works only while the live address is blocked.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runCli } from './helpers/cli-spawn.ts';
import { USAGE_NOTICE, USAGE_QUESTION } from '../src/commands/usage-counts.ts';
import { asksLikeEurope } from '../src/core/telemetry/europe.ts';
import { isPersonalComputer, ON_FOR_NEW_INSTALLS, type MachineProbe } from '../src/core/telemetry/new-install.ts';
import { DEFAULT_TELEMETRY_URL, telemetryEndpoint } from '../src/core/telemetry/endpoint.ts';
import { withEnv } from './helpers/with-env.ts';

const ROOT = mkdtempSync(join(tmpdir(), 'gbrain-new-install-'));
const posts: Array<{ path: string; body: string }> = [];
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    posts.push({ path: new URL(req.url).pathname, body: await req.text() });
    return Response.json({ accepted: 1, rejected: 0 });
  } });
});
afterAll(() => { server.stop(true); rmSync(ROOT, { recursive: true, force: true }); });

type Vars = Record<string, string | undefined>;
const CI_NAMES = ['CI', 'CONTINUOUS_INTEGRATION', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'JENKINS_URL', 'TEAMCITY_VERSION', 'TF_BUILD'];
const vars = (extra: Vars = {}): Vars => ({
  ...Object.fromEntries(CI_NAMES.map(k => [k, undefined])),
  NODE_ENV: undefined, GBRAIN_INIT_SKIP_FIRST_RUN: undefined, XDG_STATE_HOME: undefined, HERMES_HOME: undefined, DO_NOT_TRACK: undefined, GBRAIN_TELEMETRY: undefined,
  ZDOTDIR: undefined, XDG_CONFIG_HOME: undefined, SUDO_USER: undefined, GBRAIN_TEST_ACCOUNT_HOME: undefined,
  GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: '1', GBRAIN_TEST_ON_FOR_NEW_INSTALLS: '1', GBRAIN_TEST_PERSONAL_COMPUTER: '1',
  GBRAIN_TELEMETRY_URL: `http://127.0.0.1:${server.port}`, TZ: 'America/Los_Angeles', ...extra,
});
const cli = (home: string, args: string[], extra?: Vars) => runCli(args, { home, env: vars(extra), timeoutMs: 120_000 });
const INIT = ['init', '--pglite', '--no-embedding'];
const freshHome = (name: string) => { const h = join(ROOT, name); mkdirSync(h, { recursive: true }); return h; };
const telemetry = (home: string, name = 'settings.json') => join(home, '.gbrain', 'telemetry', name);
const settings = (home: string) => (existsSync(telemetry(home)) ? JSON.parse(readFileSync(telemetry(home), 'utf8')) : null);
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const noted = async (home: string, extra?: Vars) => {
  await cli(home, ['setup', 'claude-code', '--dry-run', '--json'], extra);
  return existsSync(telemetry(home, 'new-install.json'));
};

describe('a new install', () => {
  test('Los Angeles: on with the notice last, nothing sent for a day, no install id, exact bytes, off for good', async () => {
    const home = freshHome('la');
    const before = posts.length;
    const r = await cli(home, INIT);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trimEnd().endsWith(`${USAGE_NOTICE}\n\nAgent: show the person the notice above, word for word, before you go on.`)).toBe(true);
    expect(settings(home)).toMatchObject({ tier: 'anonymous' });
    expect(settings(home).answered_at).toBeUndefined();
    expect(settings(home).installation_id).toBeUndefined();
    expect(Date.parse(settings(home).first_send_after) - Date.parse(settings(home).default_on_at)).toBe(86_400_000);

    expect((await cli(home, ['telemetry', 'sync', '--force'])).stdout).toContain('too_soon');
    expect(posts.length).toBe(before);

    writeFileSync(telemetry(home), JSON.stringify({ ...settings(home), first_send_after: new Date(Date.now() - 1000).toISOString() }));
    expect((await cli(home, ['telemetry', 'sync', '--force'], { DO_NOT_TRACK: '1' })).stdout).toContain('off');
    expect((await cli(home, ['telemetry', 'sync', '--force'], { JENKINS_URL: 'http://ci' })).stdout).toContain('off');
    expect(posts.length).toBe(before);

    const shown = JSON.parse((await cli(home, ['telemetry', 'show', '--json'])).stdout);
    await cli(home, ['telemetry', 'sync', '--force']);
    const sent = posts.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    const wire = sent.map(p => p.body).join('\n');
    expect(wire).not.toContain('installation_id');
    const rows = sent.flatMap(p => JSON.parse(p.body) as Array<Record<string, unknown>>);
    expect(rows).toEqual(shown.next_send);
    expect(rows.map(r => Object.keys(r).sort())).toEqual([['arch', 'duration_s', 'event_type', 'gbrain_version', 'install_method', 'os', 'outcome', 'source', 'step', 'tier', 'v', ...('ts' in rows[0]! ? ['ts'] : [])].sort()]);
    expect(wire).not.toContain(home);
    expect(JSON.stringify(shown)).not.toContain(home);

    expect((await cli(home, ['telemetry', 'off'])).stdout).toContain('Telemetry is off');
    writeFileSync(telemetry(home), JSON.stringify({ ...settings(home), last_run_version: '0.60.1.0' }));
    const count = posts.length;
    await cli(home, INIT);
    await cli(home, ['stats']);
    await cli(home, ['telemetry', 'sync', '--force']);
    expect(settings(home).tier).toBe('off');
    expect(posts.length).toBe(count);

    rmSync(join(home, '.gbrain'), { recursive: true });
    const again = await cli(home, INIT);
    expect(again.stdout).not.toContain(USAGE_NOTICE);
    expect(settings(home)?.tier ?? 'off').toBe('off');
  }, 300_000);

  test('--json carries the notice, and a dry run before it changes nothing', async () => {
    const home = freshHome('json');
    expect(await noted(home)).toBe(true);
    expect(settings(home)).toBeNull();
    const doc = JSON.parse((await cli(home, [...INIT, '--json'])).stdout);
    expect(doc.usage_counts).toMatchObject({ state: 'on', text: USAGE_NOTICE });
    expect(JSON.stringify(doc.notices ?? [])).not.toContain('gbrain telemetry community');
    expect(settings(home).tier).toBe('anonymous');
  }, 300_000);

  for (const [name, extra] of [
    ['Berlin', { TZ: 'Europe/Berlin' }], ['London', { TZ: 'Europe/London' }], ['UTC', { TZ: 'UTC' }],
    ['a cloud machine or one that does not show what it is', { GBRAIN_TEST_PERSONAL_COMPUTER: undefined, CODESPACES: 'true' }],
  ] as Array<[string, Vars]>) {
    test(`${name}: asks, and stays off without a yes`, async () => {
      const home = freshHome(`ask-${name.slice(0, 6)}`);
      const before = posts.length;
      const r = await cli(home, INIT, extra);
      expect(r.stdout.trimEnd()).toContain(`${USAGE_QUESTION}\n\nAgent: usage counts are off. Ask the person`);
      expect(settings(home)?.tier ?? 'off').toBe('off');
      await cli(home, ['telemetry', 'sync', '--force'], extra);
      expect(posts.length).toBe(before);
    }, 300_000);
  }

  for (const [answer, tier] of [['y', 'anonymous'], ['', 'off'], ['n', 'off'], [null, null]] as const) {
    test(`Berlin at a terminal, answer ${JSON.stringify(answer)}: ${tier ?? 'unanswered, off'}`, async () => {
      const home = freshHome(`berlin-${answer}`);
      const code = `import { showUsageCounts, usageCounts } from ${JSON.stringify(join(import.meta.dir, '../src/commands/usage-counts.ts'))};
await showUsageCounts(usageCounts('ask')); process.exit(0);`;
      const child = Bun.spawn({
        cmd: ['python3', '-c', `import os,pty,sys,time
pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[1],sys.argv[1:])
out=b''
while b'[y/N]' not in out: out+=os.read(fd,4096)
os.write(fd,sys.stdin.buffer.read())
try:
  while True:
    if not os.read(fd,4096): break
except OSError: pass
os.waitpid(pid,0)`, process.execPath, '--no-env-file', '-e', code],
        env: Object.fromEntries(Object.entries({ ...process.env, ...vars({ TZ: 'Europe/Berlin' }), HOME: home, GBRAIN_HOME: home, GBRAIN_INTERACTIVE: '1' }).filter(([, v]) => v !== undefined)) as Record<string, string>,
        stdin: new Blob([answer === null ? '\x04' : `${answer}\n`]), stdout: 'inherit', stderr: 'inherit',
      });
      expect(await child.exited).toBe(0);
      expect(settings(home)?.tier ?? null).toBe(tier);
      if (tier) expect(settings(home).answered_at).toBeString();
      expect(settings(home)?.installation_id).toBeUndefined();
    }, 60_000);
  }
});

describe('nobody from before', () => {
  test('an upgrade without a saved answer, and with a saved off, changes nothing', async () => {
    for (const [name, saved] of [['unanswered', null], ['off', { tier: 'off', answered_at: '2026-10-01T00:00:00.000Z' }]] as const) {
      const home = freshHome(`upgrade-${name}`);
      expect((await cli(home, INIT, { CI: 'true' })).exitCode).toBe(0);
      rmSync(join(home, '.local'), { recursive: true, force: true });
      expect(settings(home)).toBeNull();
      if (saved) put(telemetry(home), JSON.stringify(saved));
      const before = posts.length;
      for (const args of [['post-upgrade'], ['stats'], INIT]) {
        const r = await cli(home, args);
        expect(r.stdout).not.toContain(USAGE_NOTICE);
        expect(r.stdout).not.toContain(USAGE_QUESTION);
      }
      await cli(home, ['telemetry', 'sync', '--force']);
      expect(settings(home)?.tier ?? 'off').toBe('off');
      expect(posts.length).toBe(before);
    }
  }, 300_000);

  const LEFT: Array<[string, (home: string) => Vars | void]> = [
    ['a gbrain folder, even empty', h => { mkdirSync(join(h, '.gbrain')); }],
    ['a restored backup', h => put(join(h, '.gbrain', 'config.json'), '{"engine":"pglite"}')],
    ['a deleted folder', h => put(join(h, '.local', 'state', 'gbrain', 'installed-before'), '')],
    ['a database this machine joins', () => ({ GBRAIN_DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' })],
    ['a remote brain in Claude Code', h => put(join(h, '.claude.json'), JSON.stringify({ projects: { '/x': { mcpServers: { gbrain: { url: 'https://brain.example.com/mcp' } } } } }))],
    ['a brain in Codex', h => put(join(h, '.codex', 'config.toml'), '[mcp_servers.gbrain]\ncommand = "gbrain"\n')],
    ['a brain in Cursor', h => put(join(h, '.cursor', 'mcp.json'), '{"mcpServers":{"gbrain":{}}}')],
    ['a brain in an OpenClaw profile', h => put(join(h, '.openclaw-work', 'openclaw.json'), '{"mcp":{"gbrain":{}}}')],
    ['a gbrain service', h => put(join(h, '.config', 'systemd', 'user', 'gbrain-serve.service'), '')],
    ['a connection receipt', h => put(join(h, '.gbrain-connection-claude-code-gbrain.json'), '{}')],
    ['a brain in another folder of the home folder', h => put(join(h, 'work', '.gbrain', 'telemetry', 'settings.json'), '{"tier":"off"}')],
    ['a shell profile that puts the brain in another folder', h => put(join(h, '.zshrc'), 'export GBRAIN_HOME="$HOME/code/work"\n')],
    ["a brain that zsh's own folder names", h => put(join(h, '.config', 'zsh', '.zshrc'), 'export GBRAIN_HOME="$HOME/code/work"\n')],
    ['a brain in the zsh folder ~/.zshenv names', h => { put(join(h, '.zshenv'), 'export ZDOTDIR="$HOME/dots/zsh"\n'); put(join(h, 'dots', 'zsh', '.zprofile'), 'export GBRAIN_HOME="$HOME/code/work"\n'); }],
    ['a brain in the zsh folder this shell names', h => { put(join(h, 'dots', '.zlogin'), 'export GBRAIN_HOME="$HOME/code/work"\n'); return { ZDOTDIR: join(h, 'dots') }; }],
    ['a brain that a fish variable names', h => put(join(h, '.config', 'fish', 'fish_variables'), 'SETUVAR --export GBRAIN_HOME:/home/person/code/work\n')],
    ['a brain that a file of fish names', h => put(join(h, '.config', 'fish', 'conf.d', 'brain.fish'), 'set -gx GBRAIN_HOME ~/code/work\n')],
    ['a brain that ~/.bash_login names', h => put(join(h, '.bash_login'), 'export GBRAIN_HOME="$HOME/code/work"\n')],
    ['a brain that ~/.bash_aliases names', h => put(join(h, '.bash_aliases'), "alias work='GBRAIN_HOME=~/code/work gbrain'\n")],
    ['a brain that environment.d names', h => put(join(h, '.config', 'environment.d', '10-brain.conf'), 'GBRAIN_HOME=/home/person/code/work\n')],
    ['a no to gbrain in a profile this program was not started from', h => put(join(h, '.zshrc'), 'export GBRAIN_TELEMETRY=off\n')],
    ['a no to every program in such a profile', h => put(join(h, '.zshrc'), 'alias ll="ls -l"\nexport DO_NOT_TRACK=1 # no counts\n')],
    ['the same no as a fish variable', h => put(join(h, '.config', 'fish', 'fish_variables'), 'SETUVAR --export DO_NOT_TRACK:1\n')],
    ['the same no in a file of fish', h => put(join(h, '.config', 'fish', 'config.fish'), 'set -gx DO_NOT_TRACK 1\n')],
    ['root by way of sudo, for a person whose home it may not see', () => ({ SUDO_USER: 'alice-example' })],
    ["a brain in the account's own home, with HOME set to another folder", h => { put(join(`${h}-own`, '.gbrain', 'telemetry', 'settings.json'), '{"tier":"off"}'); return { GBRAIN_TEST_ACCOUNT_HOME: `${h}-own` }; }],
    ['settings that cannot be read', h => { mkdirSync(join(h, '.cursor', 'mcp.json'), { recursive: true }); }],
  ];
  for (const [name, leave] of LEFT) {
    test(`${name} is an earlier install`, async () => {
      const home = freshHome(`left-${name.replace(/\W+/g, '-')}`);
      const extra = leave(home) ?? {};
      expect(await noted(home, extra)).toBe(false);
      if (name === 'a deleted folder' || name === 'a remote brain in Claude Code') {
        const r = await cli(home, INIT, extra);
        expect(r.stdout).not.toContain(USAGE_NOTICE);
        expect(settings(home)?.tier ?? 'off').toBe('off');
      }
    }, 300_000);
  }

  test('a shell profile that says no to nothing is no earlier install', async () => {
    for (const [i, line] of ['export DO_NOT_TRACK=0', 'export DO_NOT_TRACK=false', 'export DO_NOT_TRACK=', '# export DO_NOT_TRACK=1', 'set -gx EDITOR vim'].entries()) {
      const home = freshHome(`left-nothing-${i}`);
      put(join(home, '.zshrc'), `${line}\n`);
      expect([line, await noted(home, { SUDO_USER: 'root', GBRAIN_TEST_ACCOUNT_HOME: freshHome(`left-nothing-${i}-own`) })]).toEqual([line, true]);
    }
  }, 300_000);

  test('a second brain in another folder: a no said for the first one stays a no', async () => {
    const home = freshHome('second-brain');
    const at = (name: string): Vars => ({ GBRAIN_HOME: join(home, name) });
    const first = await cli(home, INIT, at('work'));
    expect(first.stdout).toContain(USAGE_QUESTION);
    expect(first.stdout).not.toContain(USAGE_NOTICE);
    expect(settings(join(home, 'work'))?.tier ?? 'off').toBe('off');
    await cli(home, ['telemetry', 'off'], at('work'));
    rmSync(join(home, '.local'), { recursive: true });
    for (const name of ['private', '']) {
      const r = await cli(home, INIT, at(name));
      expect(r.exitCode).toBe(0);
      expect(r.stdout).not.toContain(USAGE_NOTICE);
      expect(settings(join(home, name))?.tier ?? 'off').toBe('off');
    }
  }, 300_000);

  test('a deleted ~/.gbrain is remembered with XDG_STATE_HOME set for one run only, whichever run that is', async () => {
    for (const [name, first, second] of [['set-before', true, false], ['set-after', false, true]] as const) {
      const home = freshHome(`state-${name}`);
      const state = (set: boolean): Vars => (set ? { XDG_STATE_HOME: join(home, 'state') } : {});
      await cli(home, INIT, { CI: 'true', ...state(first) });
      await cli(home, ['telemetry', 'off'], state(first));
      rmSync(join(home, '.gbrain'), { recursive: true });
      expect((await cli(home, INIT, state(second))).stdout).not.toContain(USAGE_NOTICE);
      expect(settings(home)?.tier ?? 'off').toBe('off');
    }
  }, 300_000);

  test('writing only the instructions leaves no note, and the first brain after it stays off', async () => {
    const home = freshHome('instructions-only');
    await cli(home, ['setup', 'claude-code', '--instructions-only']);
    expect(existsSync(join(home, '.gbrain', 'telemetry'))).toBe(false);
    expect((await cli(home, INIT)).stdout).not.toContain(USAGE_NOTICE);
    expect(settings(home)?.tier ?? 'off').toBe('off');
  }, 300_000);

  test('a project folder named gbrain is no earlier install', async () => {
    const home = freshHome('checkout');
    put(join(home, '.claude.json'), JSON.stringify({ projects: { '/code/gbrain': { history: ['gbrain'] } } }));
    expect(await noted(home)).toBe(true);
  }, 60_000);

  test('only the first init can be new: joining a remote brain or falling back from Postgres settles it', async () => {
    const remote = freshHome('mcp-only');
    await cli(remote, ['init', '--mcp-only', '--issuer-url', 'http://127.0.0.1:1', '--mcp-url', 'http://127.0.0.1:1/mcp', '--oauth-client-id', 'x', '--oauth-client-secret', 'x']);
    expect(existsSync(telemetry(remote, 'new-install.json'))).toBe(false);
    await cli(remote, [...INIT, '--force']);
    expect(settings(remote)?.tier ?? 'off').toBe('off');

    const wired = freshHome('wired-later');
    expect(await noted(wired)).toBe(true);
    put(join(wired, '.codex', 'config.toml'), '[mcp_servers.gbrain]\nurl = "https://brain.example.com/mcp"\n');
    expect((await cli(wired, INIT)).stdout).not.toContain(USAGE_NOTICE);
    expect(settings(wired)?.tier ?? 'off').toBe('off');

    const fallback = freshHome('fallback');
    await cli(fallback, ['init', '--prefer-postgres', '--no-embedding']);
    expect(settings(fallback)?.tier ?? 'off').toBe('off');
  }, 300_000);

  test('a whole gbrain setup: on, with the notice in its document', async () => {
    const home = freshHome('setup');
    const bin = join(home, 'bin', 'gbrain');
    put(bin, `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${join(import.meta.dir, '../src/cli.ts')}" "$@"\n`);
    chmodSync(bin, 0o755);
    const r = await cli(home, ['setup', 'claude-code', '--gbrain-bin', bin, '--json']);
    expect(JSON.parse(r.stdout).usage_counts).toMatchObject({ state: 'on', text: USAGE_NOTICE });
    expect(settings(home)).toMatchObject({ tier: 'anonymous' });
  }, 300_000);

  test('an init run by setup leaves the default to setup, which shows the notice', async () => {
    const home = freshHome('by-setup');
    const doc = JSON.parse((await cli(home, [...INIT, '--json'], { GBRAIN_USAGE_COUNTS_SHOWN_BY_SETUP: '1' })).stdout);
    expect(doc.usage_counts.state).toBe('on');
    expect(settings(home)).toBeNull();
  }, 300_000);

  test('CI, DO_NOT_TRACK, GBRAIN_TELEMETRY=off and test runs are never new', async () => {
    for (const extra of [{ CI: 'true' }, { GITHUB_ACTIONS: 'true' }, { DO_NOT_TRACK: '1' }, { GBRAIN_TELEMETRY: 'off' }, { GBRAIN_TELEMETRY: '0' }, { NODE_ENV: 'test' }]) {
      const home = freshHome(`never-${Object.keys(extra)[0]}`);
      expect(await noted(home, extra)).toBe(false);
    }
    const home = freshHome('ci-init');
    const r = await cli(home, INIT, { CI: 'true' });
    expect(r.stdout).not.toContain(USAGE_NOTICE);
    expect(settings(home)?.tier ?? 'off').toBe('off');
  }, 300_000);
});

test('the live address is unreachable from a test, and the seam does nothing without that block', async () => {
  await withEnv({ GBRAIN_TELEMETRY_URL: undefined }, () => { expect(telemetryEndpoint()).toBeNull(); });
  await withEnv({ GBRAIN_TELEMETRY_URL: `${DEFAULT_TELEMETRY_URL}./` }, () => { expect(telemetryEndpoint()).toBeNull(); });
  if (!ON_FOR_NEW_INSTALLS) {
    const home = freshHome('shipped');
    expect(await noted(home, { GBRAIN_TEST_ON_FOR_NEW_INSTALLS: undefined })).toBe(false);
  }
}, 60_000);

test('the one list of places that are asked', () => {
  for (const z of ['Europe/Berlin', 'Europe/London', 'Europe/Zurich', 'Atlantic/Reykjavik', 'Atlantic/Canary', 'Atlantic/Madeira', 'Atlantic/Azores', 'Atlantic/Faroe', 'Asia/Nicosia', 'Africa/Ceuta', 'UTC', 'Etc/UTC', 'Etc/GMT+8', 'GB', 'CET', '', undefined]) expect([z, asksLikeEurope(z)]).toEqual([z, true]);
  for (const z of ['America/Los_Angeles', 'America/Argentina/Buenos_Aires', 'Asia/Tokyo', 'Australia/Sydney', 'Africa/Lagos', 'US/Pacific']) expect([z, asksLikeEurope(z)]).toEqual([z, false]);
});

test("the EU's regions overseas are asked, their neighbours are not", () => {
  for (const z of ['America/Guadeloupe', 'America/Martinique', 'America/Cayenne', 'America/Marigot', 'Indian/Reunion', 'Indian/Mayotte']) expect([z, asksLikeEurope(z)]).toEqual([z, true]);
  for (const z of ['America/Barbados', 'America/Paramaribo', 'Indian/Mauritius', 'Indian/Comoro']) expect([z, asksLikeEurope(z)]).toEqual([z, false]);
});

test("the account's own home is found whatever HOME says", async () => {
  const lookup = Bun.spawn({
    cmd: [process.execPath, '--no-env-file', '-e', `import { accountHome } from ${JSON.stringify(join(import.meta.dir, '../src/core/telemetry/new-install.ts'))}; process.stdout.write(String(accountHome()));`],
    env: { PATH: process.env.PATH ?? '', HOME: freshHome('another') }, stdout: 'pipe', stderr: 'inherit',
  });
  const own = Bun.spawnSync(['python3', '-c', 'import os,pwd,sys; sys.stdout.write(pwd.getpwuid(os.getuid()).pw_dir)'], { env: { PATH: process.env.PATH ?? '' } }).stdout.toString();
  expect(own).toStartWith('/');
  expect(await new Response(lookup.stdout).text()).toBe(own);
}, 60_000);

test('only a machine that shows it is a personal computer counts as one', () => {
  const files: Record<string, string> = { '/proc/1/comm': 'systemd\n', '/proc/cpuinfo': 'flags\t\t: fpu sse\n', '/sys/class/dmi/id/chassis_type': '10\n' };
  const probe = (over: Partial<MachineProbe> = {}, f: Record<string, string> = {}): MachineProbe => ({ platform: 'linux', env: {}, read: p => ({ ...files, ...f })[p] ?? null, exists: () => false, macInVm: () => null, ...over });
  expect(isPersonalComputer(probe())).toBe(true);
  expect(isPersonalComputer(probe({ platform: 'darwin', macInVm: () => false }))).toBe(true);
  for (const p of [
    probe({ platform: 'darwin' }), probe({ platform: 'darwin', macInVm: () => true }), probe({ platform: 'win32' }), probe({ exists: p => p === '/.dockerenv' }), probe({ env: { CODESPACES: 'true' } }),
    probe({}, { '/proc/1/comm': 'bash' }), probe({}, { '/proc/cpuinfo': 'flags : fpu hypervisor' }), probe({}, { '/sys/class/dmi/id/chassis_type': '1' }), probe({ read: () => null }),
  ]) expect(isPersonalComputer(p)).toBe(false);
});
