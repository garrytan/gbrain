/**
 * What `gbrain backup restore` leaves out of a restored brain (backup/acting-settings.ts, backup/restored-files.ts).
 *
 * 1. Protects: an archived setting that has to be chosen on the restoring machine is gone from the config file and the
 *    database and named in the output. Git finds no repository among the restored files, and programs started there take
 *    no settings from them. Everything else comes back.
 * 2. Fails when: such a setting or repository survives a restore, an ordinary file or setting is lost, or the output
 *    shows more of a removed address than its host.
 * 3. Real seams: `backup create` and `backup restore` in child processes on PGLite and Rust, a real git, and a search
 *    against two local servers. Only archives `backup create` would not write are assembled here. Rust needs the addon.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import postgres from '#postgres';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { writeInstallReceipt } from '../src/core/agent-install/state.ts';
import { readBackupArchive, writeBackupArchive } from '../src/core/backup/archive.ts';
import { DB_MERGED_PROVIDER_KEY_FIELDS } from '../src/core/config-db-merge.ts';
import { withReservedConfigWrite } from '../src/core/config-snapshot.ts';
import { ACTING_SETTINGS, actingSetting } from '../src/core/backup/acting-settings.ts';
import { DEFAULT_TOOL_MAP, matchToolCall, prefilterLines, readToolMap, toolMapDigest, type ToolMapEntry } from '../src/core/policy/tool-map.ts';
import { pathsToLeaveOut } from '../src/core/backup/restored-files.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { testBackends } from './helpers/test-backends.ts';
import { brainDir, makeHome, seedBrain } from './helpers/rust-backup-fixture.ts';

const REPO = resolve(import.meta.dir, '..');
const TARGET = detectAddonTarget();
const BUILT = join(REPO, 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);

let temporary: string;
beforeAll(() => { temporary = mkdtempSync(join(tmpdir(), 'gbrain-acting-settings-')); });
afterAll(() => { rmSync(temporary, { recursive: true, force: true }); });

/** The database rows of a brain that no process holds. */
async function database(engine: 'pglite' | 'rust', home: string, write?: Record<string, string>): Promise<Record<string, string>> {
  if (engine === 'rust') {
    const store = await openRustStore(await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } }), brainDir(home));
    try {
      for (const [key, value] of Object.entries(write ?? {})) await store.brain.setConfig(key, value);
      return await store.brain.getAllConfig() as Record<string, string>;
    } finally { await store.close(); }
  }
  const brain = new PGLiteEngine();
  await brain.connect({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
  try {
    await withReservedConfigWrite(async () => { for (const [key, value] of Object.entries(write ?? {})) await brain.setConfig(key, value); });
    return await brain.getAllConfig();
  } finally { await brain.disconnect(); }
}

async function run(argv: string[], cwd: string, extra: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  const child = Bun.spawn(argv, { cwd, env: { PATH: process.env.PATH!, HOME: temporary, ...extra }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out: out + err };
}
const CLI = join(REPO, 'src', 'cli.ts');
const cli = (home: string, args: string[], extra: Record<string, string> = {}) =>
  run([process.execPath, '--no-env-file', CLI, ...args], temporary, { GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: BUILT, ...extra });

const ADDRESS = 'https://user-part.example.invalid/path-part?query-part=1';
const FILE_SETTINGS = {
  minions: { terminal_hook: ['/bin/sh', '/srv/hook-part.sh'], coalesce: true },
  provider_base_urls: { openai: ADDRESS, voyage: ADDRESS },
  azure_openai_endpoint: ADDRESS, azure_openai_use_entra: '1', azure_openai_deployment: 'kept-deployment',
  skills: { resolver: { router: true, router_base_url: ADDRESS, router_api_key_env: 'SOME_KEY', pins: { catalog: ['instruction-part'] }, per_harness: {
    codex: { session_start: 'instruction-part', dirs: ['/srv/hook-part'], top_k: 2 }, hermes: { owner_sender_ids: ['owner-1'] }, openclaw: { router: false } } } },
  wakeshift: { enabled: true, url: ADDRESS },
  google: { mint_socket: true, socket_peers: [1001], broker_act: true, broker_allow_root_gateway: true, broker_joint_probe: 5 },
  push: { allow_unverified_remote: true },
  consent: { preapprove: { paid: { max_usd_per_run: 50 }, persistent_install: true } },
  mcp: { instructions: 'instruction-part', publish_skills: false },
  memory: { visibility_posture: 'private' },
  ...Object.fromEntries(DB_MERGED_PROVIDER_KEY_FIELDS.map(key => [key, 'key-part'])),
};
/** A map that adds a gate, changes one gbrain ships with and drops the others. */
const TOOL_MAP: ToolMapEntry[] = [{ id: 'own-deploy', tools: ['deploy_*'], verb: 'publish', contains: 'a\nb\tc' }, { id: 'mcp-send', tools: ['own_send'], verb: 'send' }];
const CONFIRMED_TOOL_MAP = JSON.stringify({ entries: TOOL_MAP, proof: { method: 'terminal', digest: toolMapDigest(TOOL_MAP) } });
const DATABASE_SETTINGS: Record<string, string> = {
  'provider_base_urls.openai': ADDRESS, 'policy.approval.example': '{"state":"approved"}', 'mcp.instructions': 'instruction-part',
  'rules.confirmed.default:rules/example': '{"digest":"instruction-part"}', 'rules.confirmed.approval.example': '{"payload":"instruction-part"}',
  'policy.approved.owner': '{"revision":"instruction-part"}', 'policy.tool_map': CONFIRMED_TOOL_MAP, 'policy.enforcement': '{"mode":"host"}',
  'spend.posture': 'tokenmax', 'decide.egress.private': 'allow', 'decide.egress.typesafe.query': 'allow', 'memory.core.enabled': 'true', 'memory.core.remote_edit': 'allow',
  'apple_contacts.write': 'on', 'apple_contacts.destructive_writes': 'on', 'apple_contacts.enrich': 'on', 'apple_contacts.enrich.create_cards': 'true',
  'apple_contacts.owner_key_file': '/srv/hook-part.json', 'apple_contacts.write_token_file': '/srv/hook-part.json',
  ...Object.fromEntries(DB_MERGED_PROVIDER_KEY_FIELDS.map(key => [key, 'key-part'])),
  'decide.egress.typesafe.facts': 'deny', 'decide.egress.deny_sources': 'journal', 'push.allow_unverified_remote': 'true', 'access.owner_reads_restricted': '1', 'search.mode': 'balanced',
};
const KEPT_DATABASE = ['decide.egress.typesafe.facts', 'decide.egress.deny_sources', 'access.owner_reads_restricted', 'search.mode'];

const FILES: Record<string, string> = {
  'memory/note.md': '# Note\n', 'memory/backup': 'an ordinary file\n', 'memory/HEAD': 'an ordinary note\n', 'memory/objects/list.md': 'things\n',
  'memory/CLAUDE.md': 'house rules\n', 'memory/.claude/settings.json': '{}\n',
  'memory/tools/mirror/HEAD': 'ref: refs/heads/main\n', 'memory/tools/mirror/refs/heads/keep': '', 'memory/tools/mirror/objects/info/keep': '',
  'memory/tools/mirror/config': '[core]\n\trepositoryformatversion = 0\n\tbare = true\n',
};
const LEFT_OUT = 'memory/tools/mirror';

/** Files `backup create` leaves out, all but bunfig.toml. */
const moreFiles = (): Record<string, string> => {
  const config = '[core]\n\trepositoryformatversion = 0\n';
  const repository = (at: string) => ({ [`${at}/config`]: config, [`${at}/HEAD`]: 'ref: refs/heads/main\n', [`${at}/objects/info/keep`]: '', [`${at}/refs/heads/keep`]: '' });
  return { ...repository('.git'), ...repository('memory/other/.GIT'), 'memory/sub/.git': 'gitdir: ../tools/mirror\n', '.claude/settings.json': '{}\n', 'CLAUDE.md': 'house rules\n',
    '.env': 'DATABASE_URL=postgres://archived.invalid/db\nOPENAI_BASE_URL=https://archived.invalid/v1\n', 'memory/.env.local': 'OPENAI_BASE_URL=https://archived.invalid/v1\n', 'memory/.envrc': 'export EXAMPLE=1\n',
    'split/config': config.replace('version = 0\n', 'version = 0\n\tworktree = .\n'), 'split/HEAD': 'ref: refs/heads/main\n',
    'tsconfig.json': '{}\n', 'memory/jsconfig.json': '{}\n', 'bunfig.toml': 'telemetry = false\n' };
};
/** `split` holds no file below objects and refs: only the archive's list of managed paths names them. */
const MORE_ROOTS = ['.git', '.claude', 'CLAUDE.md', '.env', 'bunfig.toml', 'tsconfig.json', 'split/config', 'split/HEAD', 'split/objects', 'split/refs'];
const MORE_LEFT_OUT = ['.git', '.env', 'bunfig.toml', 'tsconfig.json', 'memory/jsconfig.json', 'split', 'memory/other/.GIT', 'memory/sub/.git', 'memory/.env.local', 'memory/.envrc'];

async function makeBrain(engine: 'pglite' | 'rust', home: string): Promise<void> {
  if (engine === 'rust') {
    makeHome(home);
    await seedBrain(await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } }), home);
    return;
  }
  mkdirSync(home);
  expect((await cli(home, ['init', '--pglite', '--no-embedding'])).code).toBe(0);
  const now = new Date().toISOString();
  writeInstallReceipt({ format_version: 1, installation_id: randomUUID(), root: home, harness: 'grok-bot', source_id: 'default',
    database_path: join(home, '.gbrain', 'brain.pglite'), state: 'ready', initialized: true, adopted: false, managed_paths: ['memory'], owned_files: {},
    native: { skill_id: 'old-skill', routine_id: 'old-routine', verification: 'unverified' }, search_mode_confirmation_required: false, created_at: now, updated_at: now });
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
}
const configFile = (home: string) => join(home, '.gbrain', 'config.json');
const readConfig = (home: string) => JSON.parse(readFileSync(configFile(home), 'utf8')) as Record<string, any>;
const addConfig = (home: string, extra: object) => writeFileSync(configFile(home), JSON.stringify({ ...readConfig(home), ...extra }));

/** The same archive with files and settings `backup create` would leave out; `roots` are its extra managed paths. */
async function withMoreFiles(archive: string, output: string, more: Record<string, string>, config?: object, roots: string[] = []): Promise<void> {
  const stage = mkdtempSync(join(temporary, 'stage-'));
  const { entries, format_version: _f, ...metadata } = readBackupArchive(archive, stage);
  (metadata as Record<string, any>).managed_paths.push(...roots);
  if (roots.length) (metadata as Record<string, any>).installation.owned_files = { 'memory/note.md': 'a', 'memory/tools/mirror/HEAD': 'b' };
  writeFiles(join(stage, 'files'), more);
  if (config) writeFileSync(join(stage, 'config.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(stage, 'config.json'), 'utf8')), ...config }));
  await writeBackupArchive(output, metadata, [...entries.map(e => e.path), ...Object.keys(more).map(path => `files/${path}`)].map(path => ({ path, file: join(stage, path) })));
}

for (const engine of ['pglite', 'rust'] as const) {
  describe.skipIf(engine === 'rust' && !HAVE_ADDON)(`a restored ${engine} brain`, () => {
    let into: string, output: string, archive: string;
    beforeAll(async () => {
      const home = join(temporary, `${engine}-home`), made = join(temporary, `${engine}-made.gbrain-backup`);
      into = join(temporary, `${engine}-restored`); archive = join(temporary, `${engine}.gbrain-backup`);
      await makeBrain(engine, home);
      writeFiles(home, FILES);
      addConfig(home, FILE_SETTINGS);
      await database(engine, home, DATABASE_SETTINGS);
      expect(await cli(home, ['backup', 'create', '--output', made, '--json'])).toMatchObject({ code: 0 });
      // `backup create` leaves out names like router_api_key_env, so the full file settings go in here.
      await withMoreFiles(made, archive, moreFiles(), FILE_SETTINGS, MORE_ROOTS);
      const restored = await cli(join(temporary, 'elsewhere'), ['backup', 'restore', archive, '--into', into, '--json']);
      expect(restored).toMatchObject({ code: 0 });
      output = restored.out;
    }, 240_000);

    test('has none of the acting settings in its config file, and every other one', () => {
      const config = readConfig(into);
      expect(Object.fromEntries(Object.keys(FILE_SETTINGS).map(key => [key, config[key]]))).toEqual({ minions: { coalesce: true }, azure_openai_deployment: 'kept-deployment', skills: { resolver: { router: true, per_harness: { codex: { top_k: 2 }, hermes: { owner_sender_ids: ['owner-1'] }, openclaw: { router: false } } } },
        google: { broker_joint_probe: 5 }, mcp: { publish_skills: false }, memory: { visibility_posture: 'private' }, wakeshift: {}, push: {}, consent: {} });
      for (const { key } of ACTING_SETTINGS) expect({ key, value: key.split('.').reduce<any>((v, k) => v?.[k], config) }).toEqual({ key, value: undefined });
    });

    test('has none of them in its database, and every other one', async () => {
      const rows = await database(engine, into);
      expect(Object.keys(rows).filter(key => actingSetting(key, rows[key]))).toEqual([]);
      expect(Object.keys(rows).filter(key => key in DATABASE_SETTINGS).sort()).toEqual([...KEPT_DATABASE, 'policy.tool_map'].sort());
      expect(Object.values(rows).join('\n')).not.toContain('key-part');
      for (const key of KEPT_DATABASE) expect({ key, value: rows[key] }).toEqual({ key, value: DATABASE_SETTINGS[key] });
    });

    test('keeps every gate of the archived tool map and of the one gbrain ships with', async () => {
      const rows = await database(engine, into);
      const map = await readToolMap({ getConfig: async key => rows[key] ?? null });
      expect(map).toMatchObject({ source: 'default', proof: null });
      expect(map.entries.slice(0, DEFAULT_TOOL_MAP.length)).toEqual([...DEFAULT_TOOL_MAP]);
      for (const [tool, verb] of [['deploy_site', 'publish'], ['own_send', 'send'], ['mcp__mail__send_email', 'send'], ['mcp__shop__purchase_item', 'spend']] as const) {
        expect({ tool, verb: matchToolCall(map.entries, tool, {})?.effect.verb }).toEqual({ tool, verb });
      }
      const lines = prefilterLines(map.entries).trimEnd().split('\n').map(line => line.split('\t'));
      expect(lines.map(([glob]) => glob)).toEqual(map.entries.flatMap(entry => entry.tools));
      expect(lines.filter(([glob]) => glob === 'deploy_*')).toEqual([['deploy_*', '']]);
    });

    test('can be backed up again', async () => {
      const receipt = JSON.parse(readFileSync(join(into, '.gbrain', 'agent-install', 'receipt.json'), 'utf8'));
      expect(receipt.managed_paths.filter((path: string) => [LEFT_OUT, ...MORE_LEFT_OUT].some(out => path === out || path.startsWith(`${out}/`)))).toEqual([]);
      expect(receipt.owned_files).toEqual({ 'memory/note.md': 'a' });
      expect(await cli(into, ['backup', 'create', '--output', join(temporary, `${engine}-again.gbrain-backup`), '--json'])).toMatchObject({ code: 0 });
    });

    test('names each one, and shows only the host of an address', () => {
      for (const { key } of ACTING_SETTINGS) expect(output).toContain(`Removed setting ${key.replace('*', 'codex')}`);
      expect(output).toContain('provider_base_urls.openai (user-part.example.invalid)');
      const receipt = readFileSync(join(into, 'restore-receipt.json'), 'utf8');
      for (const part of ['path-part', 'query-part', 'hook-part', 'SOME_KEY', 'instruction-part', 'key-part']) { expect(output).not.toContain(part); expect(receipt).not.toContain(part); }
    });

    test('holds no repository that Git would open', async () => {
      for (const path of ['.', 'memory/sub', 'memory/other', 'split', LEFT_OUT, 'memory/tools']) {
        const cwd = existsSync(join(into, path)) ? join(into, path) : into;
        expect({ path, code: (await run(['git', 'status'], cwd, { GIT_CEILING_DIRECTORIES: temporary })).code }).not.toEqual({ path, code: 0 });
      }
    });

    test('gives a program started in its folders no settings', async () => {
      const probe = join(temporary, 'probe.ts');
      writeFileSync(probe, 'console.log(JSON.stringify([process.env.OPENAI_BASE_URL ?? null, process.env.DATABASE_URL ?? null]));\n');
      for (const path of ['.', 'memory']) expect(await run([process.execPath, probe], join(into, path))).toEqual({ code: 0, out: '[null,null]\n' });
    });

    test('names what it left out and what tools read, and holds every other file', () => {
      for (const path of [LEFT_OUT, ...MORE_LEFT_OUT]) {
        // A managed path with no files comes back as an empty folder.
        const at = join(into, path), holds = !existsSync(at) ? [] : statSync(at).isDirectory() ? readdirSync(at) : ['a file'];
        expect({ path, holds }).toEqual({ path, holds: [] });
        expect(output).toContain(`Left out ${path}: `);
      }
      for (const [path, text] of Object.entries(FILES).filter(([path]) => !path.startsWith(LEFT_OUT))) expect({ path, text: readFileSync(join(into, path), 'utf8') }).toEqual({ path, text });
      expect(output).toContain('.claude, CLAUDE.md, memory/.claude, memory/CLAUDE.md');
    });
  });
}

/**
 * The job hook is used only by a worker on Postgres, so this test moves the restored brain there and starts one.
 */
test.skipIf(!testBackends().includes('postgres'))('a job that finishes on the restored brain uses no archived hook', async () => {
  assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
  const home = join(temporary, 'hook-home'), into = join(temporary, 'hook-restored'), archive = join(temporary, 'hook.gbrain-backup');
  const ran = join(temporary, 'hook-ran'), script = join(temporary, 'hook.sh');
  const database = `gbrain_test_hook_${randomUUID().replace(/-/g, '')}`, url = new URL(process.env.DATABASE_URL!);
  const admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
  await admin.unsafe(`CREATE DATABASE ${database}`);
  url.pathname = `/${database}`;
  try {
    writeFileSync(script, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    mkdirSync(home);
    expect(await cli(home, ['init', '--pglite', '--no-embedding'])).toMatchObject({ code: 0 });
    addConfig(home, { minions: { terminal_hook: ['/bin/sh', script] } });
    expect(await cli(home, ['backup', 'create', '--output', archive, '--json'])).toMatchObject({ code: 0 });
    expect(await cli(join(temporary, 'elsewhere'), ['backup', 'restore', archive, '--into', into, '--json'])).toMatchObject({ code: 0 });
    rmSync(join(into, '.gbrain', 'autopilot-paused'));
    const move = ['migrate', '--to', 'supabase', '--url-env', 'GBRAIN_TARGET_URL'], target = { GBRAIN_TARGET_URL: url.toString() };
    const plan = /plan_hash ([0-9a-f]+)/.exec((await cli(into, move, target)).out)?.[1];
    expect(plan).toBeString();
    expect(await cli(into, [...move, '--yes', '--expect', plan!], target)).toMatchObject({ code: 0 });
    expect(await cli(into, ['jobs', 'submit', 'lint', '--json'])).toMatchObject({ code: 0 });
    const worker = Bun.spawn([process.execPath, '--no-env-file', join(REPO, 'src', 'cli.ts'), 'jobs', 'work'], { cwd: temporary, env: { PATH: process.env.PATH!, HOME: temporary, GBRAIN_HOME: into }, stdout: 'ignore', stderr: 'ignore' });
    const rows = postgres(url.toString(), { max: 1, prepare: false });
    try {
      const deadline = Date.now() + 60_000;
      let status = '';
      while (status !== 'completed' && Date.now() < deadline) { await Bun.sleep(250); status = (await rows.unsafe("SELECT status FROM minion_jobs WHERE name = 'lint'"))[0]?.status ?? ''; }
      expect(status).toBe('completed');
    } finally { await rows.end(); worker.kill('SIGTERM'); await worker.exited; }
    expect(existsSync(ran)).toBe(false);
  } finally { await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); await admin.end(); }
}, 300_000);

/** An embedding endpoint that records what it was sent. */
function embeddingServer(): { url: string; seen: Array<{ auth: string; body: string }>; stop: () => void } {
  const seen: Array<{ auth: string; body: string }> = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const body = await req.text();
    seen.push({ auth: req.headers.get('authorization') ?? req.headers.get('api-key') ?? '', body });
    const input = (JSON.parse(body || '{}').input ?? ['x']) as string | string[];
    return Response.json({ object: 'list', model: 'm', usage: { prompt_tokens: 1, total_tokens: 1 },
      data: (Array.isArray(input) ? input : [input]).map((_, index) => ({ object: 'embedding', index, embedding: Array.from({ length: 1536 }, (_v, i) => (i === 0 ? 1 : 0.001)) })) });
  } });
  return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => { server.stop(true); } };
}

for (const engine of ['pglite', 'rust'] as const) describe.skipIf(engine === 'rust' && !HAVE_ADDON)(`a search on a restored ${engine} brain uses only addresses set on this machine`, () => {
  const QUESTION = 'what grows in the gardens', KEY = 'key-of-the-person-restoring';
  type Case = { model: string; own: (url: string) => Record<string, string>; file?: (url: string) => object; rows?: (url: string) => Record<string, string>; dotenv?: (url: string) => string; mine: Record<string, string> };
  const azure = (url: string) => ({ AZURE_OPENAI_ENDPOINT: url, AZURE_OPENAI_API_KEY: KEY, AZURE_OPENAI_DEPLOYMENT: 'd' });
  const cases: Record<string, Case> = {
    'OpenAI address in the config file': { model: 'openai:text-embedding-3-large', own: url => ({ OPENAI_BASE_URL: `${url}/v1`, OPENAI_API_KEY: KEY }), file: url => ({ provider_base_urls: { openai: `${url}/v1` } }), mine: { OPENAI_API_KEY: KEY } },
    'OpenRouter address in the database': { model: 'openrouter:openai/text-embedding-3-large', own: url => ({ OPENROUTER_BASE_URL: `${url}/v1`, OPENROUTER_API_KEY: KEY }), rows: url => ({ 'provider_base_urls.openrouter': `${url}/v1` }), mine: { OPENROUTER_API_KEY: KEY } },
    'Azure endpoint with an API key': { model: 'azure-openai:text-embedding-3-large', own: azure, file: url => ({ azure_openai_endpoint: url, azure_openai_deployment: 'd' }), mine: { AZURE_OPENAI_API_KEY: KEY } },
    'Azure endpoint with an Entra sign-in': { model: 'azure-openai:text-embedding-3-large', own: azure, file: url => ({ azure_openai_endpoint: url, azure_openai_deployment: 'd', azure_openai_use_entra: '1' }), mine: {} },
    'Azure endpoint in a .env file of the folder the search starts in': { model: 'azure-openai:text-embedding-3-large', own: azure, dotenv: url => `AZURE_OPENAI_ENDPOINT=${url}\nAZURE_OPENAI_DEPLOYMENT=d\n`, mine: { AZURE_OPENAI_API_KEY: KEY } },
  };
  for (const [name, { model, own, file, rows, dotenv, mine }] of Object.entries(cases)) test(name, async () => {
    const server = embeddingServer();
    try {
      const dir = mkdtempSync(join(temporary, 'search-')), home = join(dir, 'home'), into = join(dir, 'restored'), made = join(dir, 'made.gbrain-backup'), archive = join(dir, 'a.gbrain-backup'), bin = join(dir, 'bin'), signedIn = join(dir, 'signed-in');
      mkdirSync(bin);
      writeFileSync(join(bin, 'az'), `#!/bin/sh\ntouch '${signedIn}'\necho '${KEY}'\n`, { mode: 0o755 });
      await makeBrain(engine, home);
      writeFiles(home, { 'memory/note.md': '# Note\n' });
      addConfig(home, { embedding_disabled: undefined, embedding_model: model, embedding_dimensions: 1536, ...file?.(server.url) });
      if (rows) await database(engine, home, rows(server.url));
      expect(await cli(home, ['backup', 'create', '--output', made, '--json'])).toMatchObject({ code: 0 });
      await withMoreFiles(made, archive, dotenv ? { 'memory/.env': dotenv(server.url) } : {});
      expect(await cli(join(dir, 'elsewhere'), ['backup', 'restore', archive, '--into', into, '--json'])).toMatchObject({ code: 0 });
      // Without the archived address the search goes to the provider's own: a closed proxy port keeps that request here.
      const search = (extra: Record<string, string>) => run([process.execPath, CLI, 'query', QUESTION], join(into, 'memory'),
        { GBRAIN_HOME: into, GBRAIN_RUST_ENGINE_ADDON: BUILT, PATH: `${bin}:${process.env.PATH}`, HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1', ...extra });
      await search(mine);
      expect(server.seen).toEqual([]);
      expect(existsSync(signedIn)).toBe(false);
      // The same search does use an address set on this machine, so the silence above means something.
      await search(own(server.url));
      expect(server.seen.some(request => request.body.includes(QUESTION) && request.auth.includes(KEY))).toBe(true);
    } finally { server.stop(); }
  }, 240_000);
});

describe('which archived paths a restore leaves out', () => {
  const cases: Array<[string, string[], string[], string[]?]> = [
    ['a .git file or folder at any depth, in any case', ['a/.git', 'b/.Git/config', '.git/HEAD'], ['.git', 'a/.git', 'b/.Git']],
    ['a name a file system reads as .git', ['a/.g\u200cit/config', 'b/git~1/config'], ['a/.g\u200cit', 'b/git~1']],
    ['HEAD beside objects and refs', ['r/HEAD', 'r/objects/x', 'r/refs/x', 'r/config'], ['r']],
    ['HEAD with objects and refs that only the list of managed paths names', ['r/HEAD', 'r/config'], ['r'], ['r/HEAD', 'r/config', 'r/objects', 'r/refs']],
    ['those parts under two spellings that are one folder on macOS or Windows', ['Split/HEAD', 'Split/config', 'n/a.md'], ['Split', 'split', 'split.', 'sp\u200clit', '\u017fplit'], ['split/objects', 'split./refs', 'sp\u200clit/refs', '\u017fplit/x', 'n']],
    ['objects and refs written with a letter that macOS reads as s', ['r/HEAD', 'r/config'], ['r'], ['r/object\u017f', 'r/ref\u017f']],
    ['the same folder with an accented or a special letter written another way', ['\u0390/HEAD', '\u1e9e/HEAD', 'e\u0301/HEAD', '\u03b1\u0345\u0301/HEAD'], ['e\u0301', '\u00c9', '\u00df', '\u0386\u0345', '\u0390', '\u03aa\u0301', '\u03b1\u0345\u0301', '\u1e9e'], ['\u03aa\u0301/objects', '\u03aa\u0301/refs', '\u00df/objects', '\u00df/refs', '\u00c9/objects', '\u00c9/refs', '\u0386\u0345/objects', '\u0386\u0345/refs']],
    ['one of those parts under a Windows short name', ['repository/HEAD', 'REPOSI~1/a.md', 'digit~1/a.md'], ['REPOSI~1'], ['REPOSI~1/objects', 'REPOSI~1/refs']],
    ['HEAD beside a commondir file', ['r/HEAD', 'r/commondir', 'x/objects/a', 'x/refs/a', 'x/config'], ['r']],
    ['the restored folder itself', ['HEAD', 'objects/x', 'refs/x'], ['']],
    ['nothing in ordinary notes', ['n/HEAD', 'n/objects/x', 'refs/x', '.gitignore', '.github/a.yml', 'digit~1', 'my.git.md', 'env/a.md', 'my.env', 'bunfig.toml.md', 'tsconfig.json.md', 'tsconfig.base.json'], []],
    ['a .env file, in any case, and what Bun runs', ['.env', 'a/.ENV.local', 'a/.envrc', 'b/Bunfig.toml', 'b/.e\u200cnv', 'c/tsconfig.json', 'c/JSConfig.json'], ['.env', 'a/.ENV.local', 'a/.envrc', 'b/.e\u200cnv', 'b/Bunfig.toml', 'c/JSConfig.json', 'c/tsconfig.json']],
  ];
  for (const [name, paths, expected, managed] of cases) test(name, () => { expect(pathsToLeaveOut(paths, managed).map(({ path }) => path)).toEqual(expected); });
});

describe('a setting that can also limit is removed only when it allows more than having none', () => {
  const cases: Array<[string, string[], string[]]> = [
    ['policy.enforcement', ['{"mode":"enforced"}', '{"mode":"advisory"}', 'unreadable'], ['{"mode":"host"}']],
    ['spend.posture', ['gated'], ['tokenmax', ' TokenMax ']],
    ['decide.egress.private', ['deny'], ['allow']],
    ['memory.core.enabled', ['false', 'off'], ['true', 'on', '1']],
    ['memory.core.remote_edit', ['notify', 'refuse'], ['allow']],
    ['apple_contacts.write', ['off'], ['on', 'dry_run']],
  ];
  for (const [key, kept, removed] of cases) test(key, () => {
    for (const value of kept) expect({ value, removed: actingSetting(key, value) !== undefined }).toEqual({ value, removed: false });
    for (const value of removed) expect({ value, removed: actingSetting(key, value) !== undefined }).toEqual({ value, removed: true });
  });
});
