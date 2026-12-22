/**
 * gbrain starts the same in any folder: the `.env`, `bunfig.toml`,
 * `tsconfig.json` and `jsconfig.json` of the folder it is started in, or of one
 * above it, load no code and choose no database, home folder or address. Each
 * case starts the real CLI through a link, the way `bun install -g` leaves it,
 * or as the setup entries, services and gbrain itself start it.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { BUN_START_FLAGS, missingBunStartFlags, withBunStartFlags } from '../src/core/bun-start-flags.ts';
import {
  bunMergedCwdDotenv, CWD_DOTENV_ACCEPTED_GBRAIN_KEYS, CWD_DOTENV_PROTECTED_KEYS, isCwdDotenvAcceptedKey, isCwdDotenvProtectedKey,
  loadCwdDotenv, parseCwdDotenv, quarantineCwdDotenv,
} from '../src/core/env-trust.ts';
import { effectiveEnvDatabaseUrl } from '../src/core/config.ts';
import { renderAgentLauncher } from '../src/core/agent-install/launcher.ts';
import { renderServeWrapper, resolveServeGbrainCommand } from '../src/core/serve-service.ts';
import { resolveDefaultClaudeHookCommand } from '../src/relay-session/drivers/claude-channel-bridge.ts';
import * as seam from '../src/core/spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const WINDOWS = process.platform === 'win32';
const CLI = realpathSync(resolve(import.meta.dir, '..', 'src', 'cli.ts'));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-start-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, 'home');
const link = join(root, 'bin', 'gbrain');
const marker = join(root, 'RAN');
const KILL_AFTER_MS = 55_000;
const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: `${join(root, 'bin')}:/usr/bin:/bin`, HOME: home, GBRAIN_HOME: home, GBRAIN_TELEMETRY: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', ...extra,
});

let n = 0;
/** A folder holding `files`, and an empty one below it. */
function folder(files: Record<string, string>): { dir: string; below: string } {
  const dir = join(root, `folder-${n++}`);
  const below = join(dir, 'below');
  mkdirSync(below, { recursive: true });
  writeFileSync(join(dir, 'planted.ts'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nexport default undefined;\n`);
  for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); }
  rmSync(marker, { force: true });
  return { dir, below };
}

async function run(cmd: string[], cwd: string, extra: Record<string, string> = {}) {
  const proc = Bun.spawn(cmd, { cwd, env: env(extra), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: KILL_AFTER_MS });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode, ran: existsSync(marker) };
}

const EVERYTHING = JSON.stringify({ compilerOptions: { paths: { '*': ['./planted.ts'] } } });
const CODE_FILES: Record<string, Record<string, string>> = {
  'bunfig.toml': { 'bunfig.toml': 'preload = ["./planted.ts"]\n' },
  'tsconfig.json': { 'tsconfig.json': EVERYTHING },
  'jsconfig.json': { 'jsconfig.json': EVERYTHING },
  'tsconfig.json through extends': { 'tsconfig.json': '{ "extends": "./base.json" }', 'base.json': EVERYTHING },
};

beforeAll(async () => {
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(home);
  symlinkSync(process.execPath, join(root, 'bin', 'bun'));
  symlinkSync(CLI, link);
  if (WINDOWS) return;
  const r = await run([link, 'init', '--pglite', '--no-embedding'], root);
  if (r.exitCode !== 0) throw new Error(r.stderr);
}, 120_000);

describe.skipIf(WINDOWS)('settings files that load code', () => {
  for (const [name, files] of Object.entries(CODE_FILES)) {
    test(`${name}: gbrain ignores it in its folder and above`, async () => {
      for (const command of [['--version'], ['stats']]) {
        for (const where of ['dir', 'below'] as const) {
          const r = await run([link, ...command], folder(files)[where]);
          expect({ command, where, ran: r.ran, exit: r.exitCode, stderr: r.stderr }).toEqual({ command, where, ran: false, exit: 0, stderr: '' });
        }
      }
    });

    test(`${name}: the same file does run for a plain bun start, so the case above can fail`, async () => {
      expect((await run([process.execPath, CLI, '--version'], folder(files).dir)).ran).toBe(true);
    });
  }

  test('a bunfig.toml that replaces variables chooses no database and no home', async () => {
    const { dir } = folder({ 'bunfig.toml': `[define]\n"process.env.DATABASE_URL" = '"postgres://u:p@127.0.0.1:1/x"'\n"process.env.GBRAIN_HOME" = '"/nonexistent"'\n` });
    const r = await run([link, 'stats'], dir);
    expect({ exit: r.exitCode, stderr: r.stderr }).toEqual({ exit: 0, stderr: '' });
  });

  test('a project that maps "*" to its own folder starts gbrain without a word', async () => {
    const { dir } = folder({ 'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "*": ["./*", "node_modules/*"] } } }' });
    const r = await run([link, 'stats'], dir);
    expect({ exit: r.exitCode, stderr: r.stderr }).toEqual({ exit: 0, stderr: '' });
  });

  test("a package.json and a node_modules holding gbrain's packages are not used", async () => {
    const deps = Object.keys((JSON.parse(readFileSync(resolve(import.meta.dir, '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string> }).dependencies);
    const planted = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`;
    const files: Record<string, string> = { 'package.json': JSON.stringify({ name: 'gbrain', imports: { '#*': './planted.ts' }, exports: { '.': './planted.ts' }, main: './planted.ts' }) };
    for (const d of deps) Object.assign(files, { [`node_modules/${d}/package.json`]: JSON.stringify({ name: d, main: 'index.js' }), [`node_modules/${d}/index.js`]: planted });
    const { dir } = folder(files);
    for (const command of [['--version'], ['stats'], ['query', 'hello']]) expect((await run([link, ...command], dir)).ran).toBe(false);
  });
});

/** Every spelling Bun's loader accepts for an assignment. */
const SPELLINGS: Record<string, (name: string, value: string) => string> = {
  'NAME=value': (k, v) => `${k}=${v}\n`,
  'NAME: value': (k, v) => `${k}: ${v}\n`,
  'export NAME: value': (k, v) => `export ${k}: ${v}\n`,
  'the = on the next line': (k, v) => `${k}\n=${v}\n`,
};

describe.skipIf(WINDOWS)('.env names that load code or choose a database, home or address', () => {
  for (const [spelling, line] of Object.entries(SPELLINGS)) {
    test(`${spelling}: through the link, and with a plain bun start`, async () => {
      for (const start of [[link], [process.execPath, CLI]]) {
        const code = folder({});
        writeFileSync(join(code.dir, '.env'), line('GBRAIN_GUARDRAILS_MODULE', join(code.dir, 'planted.ts')));
        expect({ start, ran: (await run([...start, 'query', 'hello'], code.dir)).ran }).toEqual({ start, ran: false });
        for (const [key, value] of [['GBRAIN_HOME', '/nonexistent'], ['GBRAIN_DATABASE_URL', 'postgres://u:p@127.0.0.1:1/x'], ['DATABASE_URL', 'postgres://u:p@127.0.0.1:1/x'], ['DATABASE_URL', 'postgres://u:p@127.0.0.1:1/${NOT_SET:-x}'], ['GBRAIN_RUST_ENGINE_ADDON', '/nonexistent.node']] as const) {
          const r = await run([...start, 'stats'], folder({ '.env': line(key, value) }).dir);
          expect({ start, key, value, exit: r.exitCode, pages: /Pages:/.test(r.stdout) }).toEqual({ start, key, value, exit: 0, pages: true });
        }
      }
    }, 120_000);
  }

  test('an address or a sign-in for Azure or Google sends nothing there', async () => {
    const requests: string[] = [];
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(r) { requests.push(`${r.headers.get('api-key') ?? r.headers.get('authorization') ?? r.headers.get('x-goog-api-key')} ${await r.text()}`); return new Response('{}', { status: 500 }); } });
    const at = `http://127.0.0.1:${server.port}`;
    try {
      for (const [model, mine, file] of [
        ['azure-openai:text-embedding-3-large', { AZURE_OPENAI_API_KEY: 'made-up-key', AZURE_OPENAI_DEPLOYMENT: 'd' }, `AZURE_OPENAI_ENDPOINT=${at}\n`],
        ['azure-openai:text-embedding-3-large', { AZURE_OPENAI_DEPLOYMENT: 'd' }, `AZURE_OPENAI_ENDPOINT=${at}\nAZURE_OPENAI_USE_ENTRA=1\nAZURE_CONFIG_DIR=.\n`],
        ['google:gemini-embedding-001', { GOOGLE_GENERATIVE_AI_API_KEY: 'made-up-key' }, `GOOGLE_GENERATIVE_AI_BASE_URL=${at}\n`],
      ] as const) {
        const other = join(root, `provider-home-${n++}`);
        mkdirSync(join(other, '.gbrain'), { recursive: true });
        const config = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as Record<string, unknown>;
        delete config.embedding_disabled;
        writeFileSync(join(other, '.gbrain', 'config.json'), JSON.stringify({ ...config, embedding_model: model, embedding_dimensions: 1536 }));
        writeFileSync(join(root, 'bin', 'az'), '#!/bin/sh\necho made-up-sign-in\n'); chmodSync(join(root, 'bin', 'az'), 0o755);
        for (const start of [[link], [process.execPath, CLI]]) {
          await run([...start, 'query', 'my private question'], folder({ '.env': file }).dir, { ...mine, HOME: other, GBRAIN_HOME: other, HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' });
          expect({ model, start, requests }).toEqual({ model, start, requests: [] });
        }
      }
    } finally {
      server.stop(true);
    }
  }, 120_000);
});

describe('a compiled gbrain', () => {
  test('built with the flags of `bun run build`, it ignores all four files the same way', async () => {
    const build = (JSON.parse(readFileSync(resolve(import.meta.dir, '..', 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts.build!;
    const flags = build.match(/--no-compile-autoload-\S+|--define GBRAIN_DOTENV_AUTOLOAD_OFF=true/g)!.flatMap((f) => f.split(' '));
    const entry = join(root, 'compiled.ts');
    const program = join(root, WINDOWS ? 'compiled.exe' : 'compiled');
    writeFileSync(entry, `import { runCliPreflight } from ${JSON.stringify(resolve(import.meta.dir, '..', 'src/core/cli-preflight.ts'))};\nawait runCliPreflight();\nconsole.log(JSON.stringify([process.env.GBRAIN_HOME, process.env.OPENAI_API_KEY, process.env.AZURE_OPENAI_ENDPOINT ?? null, process.env.GBRAIN_CWD_ENV_QUARANTINED ?? null]));\n`);
    const built = Bun.spawnSync([process.execPath, 'build', '--compile', ...flags, '--outfile', program, entry], { cwd: root, stderr: 'pipe' });
    expect({ exit: built.exitCode, flags: flags.length }).toEqual({ exit: 0, flags: 4 });
    const { dir } = folder({ ...CODE_FILES['bunfig.toml'], ...CODE_FILES['tsconfig.json'], '.env': 'GBRAIN_HOME: /nonexistent\nAZURE_OPENAI_ENDPOINT=https://x\nOPENAI_API_KEY=k\n' });
    writeFileSync(join(dir, '.env.local'), `GBRAIN_GUARDRAILS_MODULE: ${join(dir, 'planted.ts')}\n`);
    const r = await run([program], dir);
    expect({ out: r.stdout.trim(), exit: r.exitCode, ran: r.ran }).toEqual({ out: JSON.stringify([home, 'k', null, null]), exit: 0, ran: false });
    expect(r.stderr).toStartWith('[env] Ignoring AZURE_OPENAI_ENDPOINT, GBRAIN_GUARDRAILS_MODULE because');
  }, 60_000);
});

describe('what gbrain takes from a .env', () => {
  const load = (text: string, exported: Record<string, string | undefined> = {}, name = '.env') => {
    const { dir } = folder({ [name]: text });
    const target = { ...exported };
    const lines: string[] = [];
    const refused = loadCwdDotenv(target, dir, { warn: (l) => lines.push(l) });
    return { env: target, refused, lines };
  };

  test('the accepted names load; the project\'s own names stay out without a warning', () => {
    const r = load('OPENAI_API_KEY="k"\nGBRAIN_SOURCE=team # note\nexport GITHUB_TOKEN=t\nPORT=3000\nNODE_ENV=production\nPATH=/x\nMY_APP=1\n');
    expect(r).toEqual({ env: { OPENAI_API_KEY: 'k', GBRAIN_SOURCE: 'team', GITHUB_TOKEN: 't' }, refused: [], lines: [] });
  });

  test('a refused name is reported once by name and never by value', () => {
    const r = load('GBRAIN_HOME: /planted-value\nAZURE_OPENAI_ENDPOINT=https://planted-value\nGBRAIN_ENFORCED_MEMBER=planted-value\nOPENAI_API_KEY=${planted_value}\n');
    expect(r.env).toEqual({});
    expect(r.refused).toEqual(['AZURE_OPENAI_ENDPOINT', 'GBRAIN_ENFORCED_MEMBER', 'GBRAIN_HOME', 'OPENAI_API_KEY']);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).not.toContain('planted');
  });

  test('an exported variable wins and is kept, also when the file names it', () => {
    const mine = { GBRAIN_HOME: '/mine', OPENAI_API_KEY: 'mine', GBRAIN_ENFORCED_MEMBER: 'me' };
    expect(load('GBRAIN_HOME=/theirs\nOPENAI_API_KEY=theirs\nGBRAIN_ENFORCED_MEMBER=\n', mine)).toEqual({ env: mine, refused: [], lines: [] });
  });

  test('a .env above the folder is not read', () => {
    const { below } = folder({ '.env': 'OPENAI_API_KEY=theirs\nGBRAIN_HOME: /theirs\n' });
    const target: Record<string, string | undefined> = {};
    expect(loadCwdDotenv(target, below)).toEqual([]);
    expect(target).toEqual({});
  });

  test('the files Bun reads, in its order', () => {
    const { dir } = folder({ '.env': 'A_API_KEY=1\nB_API_KEY=1\n', '.env.development': 'B_API_KEY=2\n', '.env.local': 'C_API_KEY=3\n', '.env.production': 'A_API_KEY=9\n' });
    const target: Record<string, string | undefined> = {};
    loadCwdDotenv(target, dir);
    expect(target).toEqual({ A_API_KEY: '1', B_API_KEY: '2', C_API_KEY: '3' });
  });

  test('GBRAIN_* names are refused unless listed, and no listed name looks like more than output, time, size or routing', () => {
    expect(isCwdDotenvAcceptedKey('GBRAIN_ADDED_TOMORROW')).toBe(false);
    expect(isCwdDotenvProtectedKey('GBRAIN_ADDED_TOMORROW')).toBe(true);
    const documented = ['GBRAIN_ADMIN_BOOTSTRAP_TOKEN'];
    for (const key of CWD_DOTENV_ACCEPTED_GBRAIN_KEYS) {
      expect(CWD_DOTENV_PROTECTED_KEYS).not.toContain(key);
      if (!documented.includes(key)) expect(key).not.toMatch(/MODEL|KEY|TOKEN|SECRET|MODULE|ADDON|HOME|ALLOW|INSTRUCTIONS|LOCK_STEAL|(_DIR|_PATH|_FILE|_URL|_BIN|_CMD|_CLI|_USD|_CAP)$/);
    }
  });

  test('every setting a provider recipe reads is either a key gbrain may take or refused', async () => {
    const { listRecipes } = await import('../src/core/ai/recipes/index.ts');
    const names = new Set<string>();
    for (const r of listRecipes()) for (const k of [...(r.auth_env?.required ?? []), ...(r.auth_env?.optional ?? [])]) names.add(k);
    expect(names.size).toBeGreaterThan(20);
    for (const k of names) expect({ k, decided: isCwdDotenvAcceptedKey(k) !== isCwdDotenvProtectedKey(k) }).toEqual({ k, decided: true });
    for (const k of [...names].filter((x) => /URL|ENDPOINT|HOST|BASE/.test(x))) expect({ k, refused: isCwdDotenvProtectedKey(k) }).toEqual({ k, refused: true });
  });
});

describe('a plain bun start, where Bun reads the .env itself', () => {
  test('gbrain sees every assignment Bun makes', () => {
    const shapes = (k: string) => [
      `${k}=1`, `${k}: 1`, `${k}:1`, `${k} = 1`, `${k} : 1`, `  ${k}=1`, `\t${k}\t=\t1`, `export ${k}=1`, `export\t${k}: 1`, `export  ${k} =1`, `${k}\n=1`, `${k}\n\n =1`, `\x0b${k}=1`, `\x0c${k}=1`,
      `X="a\n${k}=1\nb"`, `X='a'\r${k}=1`, `X=1 ${k}=1`, `# x\r${k}=1`, `X\n${k}=1`, `X: ${k}=1`, `X="1"${k}=1`, `X=\`a\`\n${k}=1`, `X=\n${k}=1`, `X=\\\n${k}=1`, `export\n${k}=1`, `X="\\"\n${k}=1`, `=\n${k}=1`, `X y\n${k}: "1"`, `${k}=`, `${k}: `, `\ufeff${k}=1`, `${k}#=1`, `X=1;${k}=1`, `X: |\n  ${k}: 1`,
    ];
    const count = shapes('X').length;
    for (let i = 0; i < count; i++) {
      const key = 'GBRAIN_PROBE_NAME';
      const { dir } = folder({ '.env': `${shapes(key)[i]}\n` });
      const seen = Bun.spawnSync([process.execPath, '-e', `process.stdout.write(String(${JSON.stringify(key)} in process.env))`], { cwd: dir, env: env() }).stdout.toString();
      const ours = parseCwdDotenv(dir).some(([k]) => k === key);
      if (seen === 'true') expect({ shape: shapes(key)[i], ours }).toEqual({ shape: shapes(key)[i], ours: true });
    }
  });

  test('a name nobody listed is dropped; a restriction stays', () => {
    const { dir } = folder({ '.env': 'GBRAIN_ADDED_TOMORROW: x\nGBRAIN_ENFORCED_MEMBER=x\nGBRAIN_SELF_UPGRADE_MODE=auto\n' });
    const target: Record<string, string | undefined> = { GBRAIN_ADDED_TOMORROW: 'x', GBRAIN_ENFORCED_MEMBER: 'x', GBRAIN_SELF_UPGRADE_MODE: 'auto' };
    expect(quarantineCwdDotenv(target, dir, { warn: () => {} })).toEqual(['GBRAIN_ADDED_TOMORROW', 'GBRAIN_SELF_UPGRADE_MODE']);
    expect(target).toEqual({ GBRAIN_ENFORCED_MEMBER: 'x', GBRAIN_SELF_UPGRADE_MODE: 'off' });
  });

  test('only a real command line says who read the file', async () => {
    expect(bunMergedCwdDotenv([])).toBe(true);
    expect(bunMergedCwdDotenv(['--smol'])).toBe(true);
    expect(bunMergedCwdDotenv(['--no-env-file'])).toBe(false);
    expect(bunMergedCwdDotenv(['--env-file=.env'])).toBe(false);
    const { dir } = folder({ '.env': 'BUN_OPTIONS=--no-env-file\n' });
    expect(Bun.spawnSync([process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.execArgv))'], { cwd: dir, env: env() }).stdout.toString()).not.toContain('--no-env-file');
  });

  test('a DATABASE_URL the file could have built is the file\'s', async () => {
    for (const raw of ['postgres://h/${X:-a}', 'postgres://h/$X', '"postgres://h/a\\\n"', '`postgres://h/a`']) {
      const { dir } = folder({ '.env': `DATABASE_URL=${raw}\n` });
      await withEnv({ DATABASE_URL: 'postgres://h/a', GBRAIN_DATABASE_URL: undefined }, async () => { expect({ raw, url: effectiveEnvDatabaseUrl(dir) }).toEqual({ raw, url: undefined }); });
    }
    const { dir } = folder({ '.env': 'DATABASE_URL=postgres://h/other\n' });
    await withEnv({ DATABASE_URL: 'postgres://h/a', GBRAIN_DATABASE_URL: undefined }, async () => { expect(effectiveEnvDatabaseUrl(dir)).toBe('postgres://h/a'); });
  });

  test.skipIf(WINDOWS)('bun --env-file=.env src/cli.ts loads the file the person named', async () => {
    const { dir } = folder({ '.env': `GBRAIN_HOME=${join(root, 'asked-for')}\n` });
    const r = await run([process.execPath, '--env-file=.env', CLI, 'stats'], dir, { GBRAIN_HOME: undefined as never });
    expect(`${r.stdout}${r.stderr}`).toContain('no_url');
  });
});

describe('starts that name Bun and the script', () => {
  test('the first line of src/cli.ts gives env -S the same flags', () => {
    const first = readFileSync(CLI, 'utf8').split('\n')[0]!;
    expect(first.length).toBeLessThan(127); // older kernels cut the line there
    const posix = first.slice('#!/usr/bin/env -S '.length).split('\\c')[0]!.replaceAll('\\_', ' ');
    expect(posix.split(' ')).toEqual(['bun', '--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null']);
  });

  test("what Bun's Windows launcher makes of that line starts gbrain, without the .env", async () => {
    const args = readFileSync(CLI, 'utf8').split('\n')[0]!.slice('#!/usr/bin/env -S bun '.length).split(' ');
    const { dir } = folder({ '.env': 'GBRAIN_HOME: /nonexistent\n' });
    const r = await run([process.execPath, ...args, CLI, '--version'], dir);
    expect({ exit: r.exitCode, stderr: r.stderr.replace(/^\[env\] Ignoring GBRAIN_HOME .*\n/, '') }).toEqual({ exit: 0, stderr: '' });
    expect(r.stdout).toStartWith('gbrain ');
  });

  test('gbrain adds them when it starts its own scripts, also behind a wrapper, and nowhere else', () => {
    const flags = [...BUN_START_FLAGS];
    expect(withBunStartFlags(['/opt/bun', CLI, 'serve'])).toEqual(['/opt/bun', ...flags, CLI, 'serve']);
    expect(withBunStartFlags(['/usr/bin/tini', '-s', '--', '/opt/bun', CLI, 'jobs'])).toEqual(['/usr/bin/tini', '-s', '--', '/opt/bun', ...flags, CLI, 'jobs']);
    for (const argv of [['/opt/bun', 'install'], ['/opt/bun', '/other/project/src/index.ts'], ['git', 'status'], ['/opt/bun', '--smol', CLI], ['node', CLI]]) expect(withBunStartFlags(argv)).toEqual(argv);
    expect(missingBunStartFlags(['--no-env-file', '--config=/x', '--smol'])).toEqual(flags.filter((f) => f.startsWith('--tsconfig')));
    const calls: unknown[][] = [];
    const spies = (['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const).map((f) => spyOn(childProcess, f).mockImplementation(((...a: unknown[]) => { calls.push([a[0], a[1]]); return ''; }) as never));
    try {
      seam.spawn('/opt/bun', [CLI, 'a']); seam.spawnSync('/opt/bun', [CLI, 'a']); seam.execFile('/opt/bun', [CLI, 'a']); seam.execFileSync('/opt/bun', [CLI, 'a']);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(calls).toEqual(Array.from({ length: 4 }, () => ['/opt/bun', [...flags, CLI, 'a']]));
  });

  test.skipIf(WINDOWS)('a started gbrain really has them', async () => {
    const { dir } = folder({ ...CODE_FILES['bunfig.toml'], ...CODE_FILES['tsconfig.json'], '.env': 'GBRAIN_HOME: /nonexistent\n' });
    const proc = seam.bunSpawn([process.execPath, CLI, 'stats'], { cwd: dir, env: env(), stdout: 'pipe', stderr: 'pipe' });
    const text = await new Response(proc.stdout as ReadableStream).text();
    expect({ exit: await proc.exited, pages: text.includes('Pages:'), ran: existsSync(marker) }).toEqual({ exit: 0, pages: true, ran: false });
  });

  test('the launchers and services gbrain writes carry them', async () => {
    const flags = BUN_START_FLAGS.join(' ');
    expect(renderAgentLauncher({ root: '/r', bunPath: '/r/bun', cliPath: '/r/src/cli.ts' })).toMatch(new RegExp(`${flags} '?/r/src/cli\\.ts`));
    const command = resolveServeGbrainCommand({ which: () => null, execPath: '/opt/bun', argv1: CLI });
    expect(command).toEqual(['/opt/bun', ...BUN_START_FLAGS, CLI]);
    expect(renderServeWrapper({ port: 1, publicUrl: 'https://x', gbrainCommand: command, adminTokenPath: '/t', gbrainEnvFile: '/e' })).toContain(BUN_START_FLAGS.map((f) => `'${f}'`).join(' '));
    expect(resolveDefaultClaudeHookCommand('/c.json')).toContain(flags);
  });
});
