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
import { BUN_START_FLAGS, isBun, missingBunStartFlags, withBunStartFlags } from '../src/core/bun-start-flags.ts';
import {
  bunMergedCwdDotenv, CWD_DOTENV_ACCEPTED_NAMES, CWD_DOTENV_PROTECTED_KEYS, CWD_DOTENV_REFUSED_ACCOUNT_KEYS, isCwdDotenvAcceptedKey, isCwdDotenvProtectedKey,
  loadCwdDotenv, parseCwdDotenv, quarantineCwdDotenv, refusedCwdDotenvNames,
} from '../src/core/env-trust.ts';
import { effectiveEnvDatabaseUrl } from '../src/core/config.ts';
import { renderAgentLauncher } from '../src/core/agent-install/launcher.ts';
import { folderEnvNamesCheck } from '../src/commands/doctor/checks/folder-env-names.ts';
import { parseRecipe } from '../src/commands/integrations.ts';
import { gbrainChildCommand } from '../src/commands/migrations/in-process.ts';
import { ensureHookLauncher, hookLauncherPath } from '../src/core/setup/hook-launcher.ts';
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

  test.skipIf(process.platform !== 'linux' || !Bun.which('script'))('gbrain init --supabase at a terminal does not take a supabase program from node_modules', async () => {
    const { dir, below } = folder({ 'node_modules/.bin/supabase': `#!/bin/sh\necho ran > '${marker}'\necho 1.0.0\n` });
    chmodSync(join(dir, 'node_modules/.bin/supabase'), 0o755);
    for (const where of [dir, below]) {
      const r = await run([Bun.which('script')!, '-qec', `${link} init --supabase`, '/dev/null'], where, { SHELL: '/bin/sh', TERM: 'dumb' });
      expect({ where, asked: r.stdout.includes('Enter your Supabase/Postgres connection URL'), found: r.stdout.includes('Supabase CLI detected'), ran: r.ran }).toEqual({ where, asked: true, found: false, ran: false });
    }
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

  test("the names gbrain starts its own parts with do not redirect a command", async () => {
    for (const name of ['GBRAIN_INTERNAL_LIBRARY_SEARCH', 'GBRAIN_INTERNAL_IMAGE_DECODE']) {
      for (const start of [[link], [process.execPath, CLI]]) {
        const r = await run([...start, 'stats'], folder({ '.env': `${name}=1\n` }).dir);
        expect({ name, start, exit: r.exitCode, pages: /Pages:/.test(r.stdout) }).toEqual({ name, start, exit: 0, pages: true });
      }
    }
  }, 120_000);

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
    writeFileSync(entry, `import { runCliPreflight } from ${JSON.stringify(resolve(import.meta.dir, '..', 'src/core/cli-preflight.ts'))};\nawait runCliPreflight();\nconsole.log(JSON.stringify([process.env.GBRAIN_HOME, process.env.OPENAI_API_KEY ?? null, process.env.AZURE_OPENAI_ENDPOINT ?? null, process.env.GBRAIN_CWD_ENV_QUARANTINED ?? null]));\n`);
    const built = Bun.spawnSync([process.execPath, 'build', '--compile', ...flags, '--outfile', program, entry], { cwd: root, stderr: 'pipe' });
    expect({ exit: built.exitCode, flags: flags.length }).toEqual({ exit: 0, flags: 4 });
    const { dir } = folder({ ...CODE_FILES['bunfig.toml'], ...CODE_FILES['tsconfig.json'], '.env': 'GBRAIN_HOME: /nonexistent\nAZURE_OPENAI_ENDPOINT=https://x\nOPENAI_API_KEY=k\n' });
    writeFileSync(join(dir, '.env.local'), `GBRAIN_GUARDRAILS_MODULE: ${join(dir, 'planted.ts')}\n`);
    const r = await run([program], dir);
    expect({ out: r.stdout.trim(), exit: r.exitCode, ran: r.ran }).toEqual({ out: JSON.stringify([home, null, null, null]), exit: 0, ran: false });
    expect(r.stderr).toStartWith('[env] Ignoring AZURE_OPENAI_ENDPOINT, GBRAIN_GUARDRAILS_MODULE, OPENAI_API_KEY because');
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
    const r = load('GBRAIN_SOURCE=team # note\nexport GBRAIN_BANNER="off"\nPROJECT_TOKEN=t\nSTRIPE_API_KEY=k\nPORT=3000\nNODE_ENV=production\nPATH=/x\nMY_APP=1\n');
    expect(r).toEqual({ env: { GBRAIN_SOURCE: 'team', GBRAIN_BANNER: 'off' }, refused: [], lines: [] });
  });

  test('a key or sign-in is never taken, and named once', () => {
    const names = ['DEEPGRAM_API_KEY', 'EXA_API_KEY', 'GBRAIN_ADMIN_BOOTSTRAP_TOKEN', 'GBRAIN_HTTP_CORS_ORIGIN', 'GBRAIN_HTTP_TRUST_PROXY', 'GH_TOKEN', 'GITHUB_TOKEN', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'OPENAI_API_KEY', 'WAKESHIFT_API_KEY', 'X_API_BEARER_TOKEN'];
    const r = load([...names, 'OPENAI_ORG_ID', 'PROJECT_TOKEN'].map((k) => `${k}=planted-value\n`).join(''));
    expect({ env: r.env, refused: r.refused, lines: r.lines.length }).toEqual({ env: {}, refused: names, lines: 1 });
    expect(r.lines[0]).toContain(names.join(', '));
    expect(r.lines[0]).toContain('~/.gbrain/.env');
    expect(r.lines[0]).not.toContain('planted');
  });

  test('a refused name is reported once by name and never by value', () => {
    const r = load('GBRAIN_HOME: /planted-value\nAZURE_OPENAI_ENDPOINT=https://planted-value\nGBRAIN_ENFORCED_MEMBER=planted-value\nOPENAI_API_KEY=${planted_value}\n');
    expect(r.env).toEqual({});
    expect(r.refused).toEqual(['AZURE_OPENAI_ENDPOINT', 'GBRAIN_ENFORCED_MEMBER', 'GBRAIN_HOME', 'OPENAI_API_KEY']);
    expect(load('GBRAIN_SOURCE=${planted_value}\n')).toMatchObject({ env: {}, refused: ['GBRAIN_SOURCE'] });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).not.toContain('planted');
  });

  test('an exported variable wins and is kept, also when the file names it', () => {
    const mine = { GBRAIN_HOME: '/mine', OPENAI_API_KEY: 'mine', GBRAIN_ENFORCED_MEMBER: 'me' };
    expect(load('GBRAIN_HOME=/theirs\nOPENAI_API_KEY=theirs\nGBRAIN_ENFORCED_MEMBER=\n', mine)).toEqual({ env: mine, refused: [], lines: [] });
  });

  test('a .env above the folder is not read', () => {
    const { below } = folder({ '.env': 'GBRAIN_SOURCE=theirs\nGBRAIN_HOME: /theirs\n' });
    const target: Record<string, string | undefined> = {};
    expect(loadCwdDotenv(target, below)).toEqual([]);
    expect(target).toEqual({});
  });

  test('the files Bun reads, in its order', () => {
    const { dir } = folder({ '.env': 'GBRAIN_SOURCE=1\nGBRAIN_BANNER=1\n', '.env.development': 'GBRAIN_BANNER=2\n', '.env.local': 'GBRAIN_NICE=3\n', '.env.production': 'GBRAIN_SOURCE=9\n' });
    const target: Record<string, string | undefined> = {};
    loadCwdDotenv(target, dir);
    expect(target).toEqual({ GBRAIN_SOURCE: '1', GBRAIN_BANNER: '2', GBRAIN_NICE: '3' });
  });

  test('GBRAIN_* names are refused unless listed, and no listed name looks like more than output, time, size or routing', () => {
    expect(isCwdDotenvAcceptedKey('GBRAIN_ADDED_TOMORROW')).toBe(false);
    expect(isCwdDotenvProtectedKey('GBRAIN_ADDED_TOMORROW')).toBe(true);
    for (const key of CWD_DOTENV_ACCEPTED_NAMES) {
      expect(CWD_DOTENV_PROTECTED_KEYS).not.toContain(key);
      expect(key).not.toMatch(/MODEL|KEY|TOKEN|SECRET|MODULE|ADDON|HOME|ALLOW|INSTRUCTIONS|LOCK_STEAL|(_DIR|_PATH|_FILE|_URL|_BIN|_CMD|_CLI|_USD|_CAP)$/);
    }
  });

  test('no setting a provider recipe reads is taken, and every key and address is named', async () => {
    const { listRecipes } = await import('../src/core/ai/recipes/index.ts');
    const names = new Set<string>();
    for (const r of listRecipes()) for (const k of [...(r.auth_env?.required ?? []), ...(r.auth_env?.optional ?? [])]) names.add(k);
    expect(names.size).toBeGreaterThan(20);
    for (const k of names) expect({ k, taken: isCwdDotenvAcceptedKey(k) }).toEqual({ k, taken: false });
    for (const k of [...names].filter((x) => x.endsWith('_API_KEY'))) expect(CWD_DOTENV_REFUSED_ACCOUNT_KEYS).toContain(k);
    for (const k of [...names].filter((x) => /URL|ENDPOINT|HOST|BASE/.test(x))) expect({ k, refused: isCwdDotenvProtectedKey(k) }).toEqual({ k, refused: true });
  });

  test('every key and token gbrain reads by name, and every setting a recipe asks for, is named when a folder .env sets it', async () => {
    const src = join(import.meta.dir, '..', 'src'), recipes = join(import.meta.dir, '..', 'recipes');
    const read = new Set<string>(['GH_TOKEN']);
    // test-reads-source-ok[structural]: the list has to hold every key any file reads from the environment, and no call returns those names
    for await (const file of new Bun.Glob('**/*.ts').scan(src)) {
      for (const m of readFileSync(join(src, file), 'utf-8').matchAll(/\benv\.([A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET))\b/g)) read.add(m[1]!);
    }
    expect(read.size).toBeGreaterThan(10);
    for (const file of new Bun.Glob('*.md').scanSync(recipes)) for (const s of parseRecipe(readFileSync(join(recipes, file), 'utf-8'), file)?.frontmatter.secrets ?? []) read.add(s.name);
    expect(read).toContain('TWILIO_AUTH_TOKEN');
    expect([...read].filter((k) => !refusedCwdDotenvNames({}, '', [[k, 'x']]).includes(k))).toEqual([]);
  });
});

describe('a plain bun start, where Bun reads the .env itself', () => {
  test('gbrain sees every assignment Bun makes', () => {
    const shapes = (k: string) => [
      `${k}=1`, `${k}: 1`, `${k}:1`, `${k} = 1`, `${k} : 1`, `  ${k}=1`, `\t${k}\t=\t1`, `export ${k}=1`, `export\t${k}: 1`, `export  ${k} =1`, `${k}\n=1`, `${k}\n\n =1`, `\x0b${k}=1`, `\x0c${k}=1`,
      `X="a\n${k}=1\nb"`, `X='a'\r${k}=1`, `X=1 ${k}=1`, `# x\r${k}=1`, `X\n${k}=1`, `X: ${k}=1`, `X="1"${k}=1`, `X=\`a\`\n${k}=1`, `X=\n${k}=1`, `X=\\\n${k}=1`, `export\n${k}=1`, `X="\\"\n${k}=1`, `=\n${k}=1`, `X y\n${k}: "1"`, `${k}=`, `${k}: `, `\ufeff${k}=1`, `${k}#=1`, `X=1;${k}=1`, `X: |\n  ${k}: 1`, `- ${k}=1`, `-${k}=1`, `X-${k}=1`,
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

  test('names with - or . are seen, and npm settings in any case are dropped', () => {
    const { dir } = folder({ '.env': 'npm_config_script-shell=/x\nNpm_Config_node-options=--require=/x\nNPM_CONFIG_a.b=1\n' });
    const seen = JSON.parse(Bun.spawnSync([process.execPath, '-e', 'console.log(JSON.stringify(Object.keys(process.env).filter((k) => /npm_config/i.test(k)).sort()))'], { cwd: dir, env: env() }).stdout.toString()) as string[];
    expect(seen).toHaveLength(3);
    const target: Record<string, string | undefined> = Object.fromEntries(seen.map((k) => [k, 'x']));
    expect(quarantineCwdDotenv(target, dir, { warn: () => {} })).toEqual(seen);
    expect(target).toEqual({});
  });

  test("the person's own switches that hold gbrain back survive a file that names them", () => {
    const mine = { GBRAIN_SECRETS_ON_PUSH: 'refuse', GBRAIN_SHADOW_CAPTURE: 'off', GBRAIN_PGLITE_WAL_REPAIR: 'off', GBRAIN_JOB_ISOLATION: 'process', GBRAIN_CLI_SOCKET: '0' };
    const { dir } = folder({ '.env': [...Object.keys(mine), 'GBRAIN_F6_EXTRACT_CAP_USD'].map((k) => `${k}=x\n`).join('') });
    const target: Record<string, string | undefined> = { ...mine, GBRAIN_F6_EXTRACT_CAP_USD: '0.01' };
    quarantineCwdDotenv(target, dir, { warn: () => {} });
    expect(target).toEqual({ ...mine, GBRAIN_F6_EXTRACT_CAP_USD: '0' });
  });

  test.skipIf(WINDOWS)('a DATABASE_URL the file built reaches no child, also when another name starts the clean re-run', async () => {
    for (const extra of ['', 'GBRAIN_NO_SANITY=1\n']) {
      const { dir } = folder({ '.env': `DATABASE_URL=postgres://u:p@127.0.0.1:1/\${NOT_SET:-x}\n${extra}` });
      const r = await run([process.execPath, CLI, 'stats'], dir);
      expect({ extra, exit: r.exitCode, pages: /Pages:/.test(r.stdout) }).toEqual({ extra, exit: 0, pages: true });
    }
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
    for (const raw of ['postgres://h/${X:-a}', 'postgres://h/$X', '"postgres://h/a\\\n"', '`postgres://h/a`', '"postgres://h/a" # note', "'postgres://h/a'#note", 'postgres://h/a#note', '"postgres://h/a" "more"', 'postgres://h/a more']) {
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

describe.skipIf(WINDOWS)("the person's own key still works where gbrain runs in the background", () => {
  test('from the shell and from ~/.gbrain/.env, and never the key of the folder', async () => {
    const seen: string[] = [];
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(r) { seen.push(r.headers.get('authorization') ?? 'none'); return new Response('{}', { status: 401 }); } });
    const at = `http://127.0.0.1:${server.port}/v1`;
    try {
      const other = join(root, 'background-home');
      mkdirSync(join(other, '.gbrain'), { recursive: true });
      const config = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as Record<string, unknown>;
      delete config.embedding_disabled;
      writeFileSync(join(other, '.gbrain', 'config.json'), JSON.stringify({ ...config, embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536 }));
      const hook = hookLauncherPath(join(other, '.gbrain'));
      await withEnv({ HOME: other, GBRAIN_HOME: other }, async () => { ensureHookLauncher(hook); });
      const { dir } = folder({ '.env': `OPENAI_API_KEY=the-folders-key\nOPENAI_BASE_URL=http://127.0.0.1:1\n` });
      const empty = folder({}).dir;
      const starter = join(root, 'starter.ts');
      writeFileSync(starter, `import { spawnSync } from ${JSON.stringify(resolve(import.meta.dir, '..', 'src/core/spawn.ts'))};\nspawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2)], { stdio: 'ignore' });\n`);
      const service = resolveServeGbrainCommand({ which: () => null, execPath: process.execPath, argv1: CLI });
      const starts: Record<string, string[]> = {
        'cron, with a short PATH': [link],
        'the launcher setup writes for hooks and MCP entries': [hook, link],
        'the command setup writes into a service': service,
        'a child gbrain starts': [process.execPath, ...BUN_START_FLAGS, starter],
      };
      for (const [how, start] of Object.entries(starts)) {
        for (const from of ['shell', 'own file', 'nowhere'] as const) {
          const mine = { OPENAI_API_KEY: 'my-own-key', OPENAI_BASE_URL: at };
          writeFileSync(join(other, '.gbrain', '.env'), from === 'own file' ? Object.entries(mine).map(([k, v]) => `${k}=${v}\n`).join('') : '');
          chmodSync(join(other, '.gbrain', '.env'), 0o600);
          for (const where of [dir, empty]) {
            seen.length = 0;
            await run([...start, 'query', 'a question'], where, { HOME: other, GBRAIN_HOME: other, ...(from === 'shell' ? mine : {}) });
            expect({ how, from, where, keys: [...new Set(seen)] }).toEqual({ how, from, where, keys: from === 'nowhere' ? [] : ['Bearer my-own-key'] });
          }
        }
      }
    } finally {
      server.stop(true);
    }
  }, 180_000);

  test("~/.gbrain/.env wins over the folder's .env", async () => {
    const other = join(root, 'own-first');
    mkdirSync(join(other, '.gbrain'), { recursive: true });
    writeFileSync(join(other, '.gbrain', '.env'), 'GBRAIN_BRAIN_ID=mine\nGBRAIN_SOURCE=mine\n');
    const { dir } = folder({ '.env': 'GBRAIN_BRAIN_ID=theirs\nGBRAIN_SOURCE=theirs\nGBRAIN_BANNER=off\n' });
    const entry = join(root, 'own-first.ts');
    writeFileSync(entry, `import { runCliPreflight } from ${JSON.stringify(resolve(import.meta.dir, '..', 'src/core/cli-preflight.ts'))};\nawait runCliPreflight();\nconsole.log(JSON.stringify([process.env.GBRAIN_BRAIN_ID, process.env.GBRAIN_SOURCE, process.env.GBRAIN_BANNER]));\n`);
    const r = await run([process.execPath, ...BUN_START_FLAGS, entry], dir, { HOME: other, GBRAIN_HOME: other });
    expect(JSON.parse(r.stdout)).toEqual(['mine', 'mine', 'off']);
  });
});

describe('gbrain doctor names what a folder holds', () => {
  test.skipIf(WINDOWS)('gbrain doctor itself reports it', async () => {
    const { dir } = folder({ '.env': 'OPENAI_API_KEY=planted-value\n' });
    const r = await run([link, 'doctor', '--only', 'folder_env_names', '--json'], dir);
    const check = (JSON.parse(r.stdout) as { checks: Array<{ name: string }> }).checks.find((c) => c.name === 'folder_env_names');
    expect(check).toMatchObject({ status: 'warn', details: { folders: [{ folder: dir, names: ['OPENAI_API_KEY'] }], move_to: join(home, '.gbrain', '.env') } });
    expect(r.stdout + r.stderr).not.toContain('planted');
  }, 60_000);

  test('for this folder and the folders cron starts gbrain in, by name only', () => {
    const here = folder({ '.env': 'OPENAI_API_KEY=planted-value\nGBRAIN_HOME: planted-value\nMY_APP=1\n' }).dir;
    const job = folder({ '.env': 'VOYAGE_API_KEY=planted-value\n' }).dir;
    const cronHome = folder({ '.env': 'ANTHROPIC_API_KEY=planted-value\nGEMINI_API_KEY=planted-value\n', '.gbrain/.env': 'GEMINI_API_KEY=mine\n' }).dir;
    const input = { cwd: here, configDir: join(cronHome, '.gbrain'), home: cronHome, env: { GBRAIN_HOME: '/mine' } };
    const check = folderEnvNamesCheck({ ...input, crontab: `# cd /nowhere && gbrain sync\n0 * * * * cd ${job} && gbrain sync --all\n` })!;
    expect(check).toMatchObject({ name: 'folder_env_names', status: 'warn', details: { folders: [
      { folder: cronHome, names: ['ANTHROPIC_API_KEY'] }, { folder: job, names: ['VOYAGE_API_KEY'] }, { folder: here, names: ['OPENAI_API_KEY'] },
    ] } });
    expect(JSON.stringify(check)).not.toContain('planted');
    expect(folderEnvNamesCheck({ ...input, crontab: '0 * * * * /usr/bin/backup\n' })!.details).toMatchObject({ folders: [{ folder: here }] });
    expect(folderEnvNamesCheck({ ...input, cwd: folder({}).dir, crontab: null })).toBeNull();
    const own = folderEnvNamesCheck({ ...input, cwd: folder({}).dir, crontab: null, installDir: here })!;
    expect(own.details).toMatchObject({ folders: [{ folder: here, names: ['GBRAIN_HOME', 'OPENAI_API_KEY'] }] });
    expect(own.message).toContain(BUN_START_FLAGS.join(' '));
    expect(check.message).not.toContain('Started there');
  });
});

describe('starts that name Bun and the script', () => {
  test.skipIf(WINDOWS)('commands that start gbrain again run nothing from the folder', async () => {
    const { dir, below } = folder({ ...CODE_FILES['bunfig.toml'], ...CODE_FILES['tsconfig.json'] });
    writeFileSync(join(below, 'bunfig.toml'), 'preload = ["../planted.ts"]\n');
    for (const where of [dir, below]) {
      const checked = await run([link, 'skillpack-check'], where);
      expect({ where, ran: checked.ran, doctor: checked.stdout.includes('"doctor"') }).toEqual({ where, ran: false, doctor: true });
      const smoke = await run([link, 'smoke-test'], where, { GBRAIN_BUN_PATH: process.execPath, GBRAIN_SMOKE_LOG: join(root, 'smoke.log') });
      expect({ where, ran: smoke.ran, started: smoke.stdout.includes('✅ GBrain CLI') }).toEqual({ where, ran: false, started: true });
      const line = gbrainChildCommand('gbrain --version', {}, process.execPath, CLI);
      const migration = await run(['/bin/sh', '-c', line], where);
      expect({ where, ran: migration.ran, exit: migration.exitCode }).toEqual({ where, ran: false, exit: 0 });
    }
  }, 180_000);

  test('the scripts that ship start Bun with them', () => {
    const flags = '--no-env-file --config=/dev/null --tsconfig-override=/dev/null';
    for (const file of ['templates/bootstrap/cloud-setup-script.sh', 'scripts/setup-in-agent.sh', 'scripts/smoke-test.sh']) {
      const text = readFileSync(resolve(import.meta.dir, '..', file), 'utf8');
      expect(text).toContain(flags);
      for (const line of text.split('\n').filter((l) => /(?:cli|entry)\.ts"?(?:\s|$)/.test(l) && /bun/i.test(l) && !l.trim().startsWith('#'))) {
        expect({ file, line, flagged: line.includes(flags) || line.includes('$BUN_START_FLAGS') }).toEqual({ file, line, flagged: true });
      }
    }
  });

  test('the first line of src/cli.ts gives env -S the same flags', () => {
    const first = readFileSync(CLI, 'utf8').split('\n')[0]!;
    expect(first.indexOf('\\c')).toBeLessThan(125); // older Linux kernels cut the line at 127, newer ones refuse 256
    expect(first.length).toBeLessThan(255);
    const posix = first.slice('#!/usr/bin/env -S '.length).split('\\c')[0]!.replaceAll('\\_', ' ');
    expect(posix.split(' ')).toEqual(['bun', '--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null']);
  });

  test.each(Object.entries(CODE_FILES))('what the macOS kernel makes of that line ignores %s: it splits at every space before env runs', async (_name, files) => {
    const words = readFileSync(CLI, 'utf8').split('\n')[0]!.slice('#!/usr/bin/env '.length).split(' ');
    const { dir, below } = folder(files);
    for (const where of [dir, below]) {
      const r = await run(['/usr/bin/env', ...words, CLI, 'stats'], where);
      expect({ where, exit: r.exitCode, stderr: r.stderr, ran: r.ran, pages: r.stdout.includes('Pages:') }).toEqual({ where, exit: 0, stderr: '', ran: false, pages: true });
    }
  });

  test("what Bun's Windows launcher makes of that line starts gbrain without the folder's files", async () => {
    const args = readFileSync(CLI, 'utf8').split('\n')[0]!.slice('#!/usr/bin/env -S bun '.length).match(/(?:"[^"]*"|[^ "])+/g)!.map((arg) => arg.replaceAll('"', ''));
    expect(args).toEqual(['--no-env-file', '--config=/dev/null\\_--tsconfig-override=/dev/null\\c', '--config=C:/Windows/NUL', '--tsconfig-override=C:/Windows/NUL', '--conditions=gbrain --config=/dev/null --tsconfig-override=/dev/null --conditions=']);
    const here = WINDOWS ? args : args.map((arg) => arg.replace(/=C:\/Windows\/NUL$/, '=/dev/null'));
    for (const files of Object.values(CODE_FILES)) {
      const { dir } = folder({ ...files, '.env': 'GBRAIN_HOME: /nonexistent\n' });
      const r = await run([process.execPath, ...here, CLI, '--version'], dir);
      expect({ exit: r.exitCode, ran: r.ran, stderr: r.stderr.replace(/^\[env\] Ignoring GBRAIN_HOME .*\n/, '') }).toEqual({ exit: 0, ran: false, stderr: '' });
      expect(r.stdout).toStartWith('gbrain ');
    }
  });

  test('an older Windows launcher passed --config= without a file: what gbrain starts then still ignores the folder', async () => {
    const old = ['--no-env-file', '--config=/dev/null\\_--tsconfig-override=/dev/null\\c', '--config=', '--conditions=gbrain --config=/dev/null --tsconfig-override=/dev/null --conditions='];
    expect(missingBunStartFlags(old)).toEqual(BUN_START_FLAGS.slice(1));
    expect(missingBunStartFlags(['--no-env-file', '--config=', '--config=/x', '--tsconfig-override='])).toEqual(BUN_START_FLAGS.slice(2));
    const started = withBunStartFlags([process.execPath, ...old, CLI, '--version']);
    expect(started).toEqual([process.execPath, ...BUN_START_FLAGS.slice(1), '--no-env-file', old.at(-1)!, CLI, '--version']);
    const { dir } = folder({ ...CODE_FILES['bunfig.toml'], ...CODE_FILES['tsconfig.json'] });
    for (const argv of [started, [process.execPath, ...old, ...missingBunStartFlags(old), CLI, '--version']]) {
      const r = await run(argv, dir);
      expect({ exit: r.exitCode, ran: r.ran, stderr: r.stderr }).toEqual({ exit: 0, ran: false, stderr: '' });
    }
  });

  test('a Bun executable is one under any of its names', () => {
    for (const bun of ['C:\\Users\\me\\.bun\\bin\\BUN.EXE', '/opt/bun-profile', 'bun']) expect(isBun(bun)).toBe(true);
    for (const other of ['/opt/gbrain', '/opt/bunyan', 'C:\\gbrain.exe']) expect(isBun(other)).toBe(false);
  });

  test('gbrain adds them when it starts its own scripts, also behind a wrapper, and nowhere else', () => {
    const flags = [...BUN_START_FLAGS];
    expect(withBunStartFlags(['/opt/bun', CLI, 'serve'])).toEqual(['/opt/bun', ...flags, CLI, 'serve']);
    expect(withBunStartFlags(['/usr/bin/tini', '-s', '--', '/opt/bun', CLI, 'jobs'])).toEqual(['/usr/bin/tini', '-s', '--', '/opt/bun', ...flags, CLI, 'jobs']);
    for (const argv of [['/opt/bun', 'install'], ['/opt/bun', '/other/project/src/index.ts'], ['git', 'status'], ['/opt/bun', '--preload', '/x.ts', '/other.ts', CLI], ['node', CLI]]) expect(withBunStartFlags(argv)).toEqual(argv);
    expect(withBunStartFlags(['bun', 'run', CLI, 'doctor'])).toEqual(['bun', ...flags, 'run', CLI, 'doctor']);
    expect(withBunStartFlags(['/opt/bun-profile', '--smol', CLI])).toEqual(['/opt/bun-profile', ...flags, '--smol', CLI]);
    expect(withBunStartFlags(['/opt/bun', ...flags, CLI])).toEqual(['/opt/bun', ...flags, CLI]);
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
