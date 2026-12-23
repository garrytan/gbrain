/**
 * #13615, rows 1 and 2: gbrain keeps its own block in CLAUDE.md, AGENTS.md and SOUL.md, files the user writes. One saved as
 * Windows-1252 or UTF-16 decodes with U+FFFD for every byte that is not UTF-8, and writing that text back put U+FFFD in the
 * user's own words for good, in the backup too. Every command here leaves such a file byte for byte as it is, takes no backup,
 * names it, asks for UTF-8 and exits non-zero; the same command then works on the file once it is UTF-8.
 * No case depends on the database engine: compile-context only reads pages for the text of its block.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { runCompileContext } from '../src/commands/compile-context.ts';
import { applyHarness, parseHarnessArgs, removeHarness, type HarnessDeps } from '../src/core/bootstrap/harness.ts';
import { harnessReceiptPath } from '../src/core/bootstrap/format.ts';
import { writeHarnessTurnHooks } from '../src/core/bootstrap/harness-brain-first.ts';
import { installAmbientWritebackBlockAt } from '../src/core/bootstrap/instructions-block.ts';
import { installHarnessConnection } from '../src/core/harness/install.ts';
import type { HarnessCredentials } from '../src/core/harness/credentials.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { brainFirstTargetAt, removeBrainFirst, syncBrainFirst } from '../src/core/setup/brain-first.ts';
import { VERSION } from '../src/version.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { claudeJson, CLEAN, codexReceipt, codexToml, createSetupFixture, receipt, settings, setup, type Box } from './helpers/setup-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const TEXT = '# My rules\n\nRéponds en français, même au café.\nNever say “naïve” – ever.\n';
const CP1252: Record<string, number> = { '“': 0x93, '”': 0x94, '’': 0x92, '–': 0x96, '—': 0x97, '…': 0x85 };
const windows1252 = (text: string) => Buffer.from([...text].map((c) => CP1252[c] ?? (c.charCodeAt(0) < 0x100 ? c.charCodeAt(0) : 0x3f)));
const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
const ENCODINGS: Array<[string, (text: string) => Buffer]> = [['Windows-1252', windows1252], ['UTF-16 LE with a byte order mark', utf16le]];
const UTF8_FILES: Array<[string, string]> = [['accents', TEXT], ['a byte order mark', `\uFEFF${TEXT}`], ['a U+FFFD the user typed', `${TEXT}The sign \uFFFD stands for a letter that was lost.\n`]];
const ASKS = 'Save it as UTF-8';
const BLOCK = 'gbrain:brain-first:begin';

const { box, tempDir, cleanup } = createSetupFixture();
afterAll(cleanup);
const put = (path: string, bytes: Buffer | string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); };
const same = (path: string, bytes: Buffer) => expect(readFileSync(path).equals(bytes)).toBe(true);
/** Every file under `dir` with its bytes, to show that a refused run changed nothing. */
const contents = (dir: string) => Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).filter((p) => !/\.lock|git-shim/.test(p) && statSync(join(dir, p)).isFile()).sort().map((p) => [p, readFileSync(join(dir, p), 'latin1')]));
const listed = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).filter((p) => !p.includes('.lock')).sort();

describe('gbrain setup', () => {
  const env = { XDG_CONFIG_HOME: undefined };
  const LANES: Array<{ args: string[]; remove: string[]; file: (b: Box) => string; wiring: (b: Box) => string[] }> = [
    { args: ['claude-code'], remove: ['--remove'], file: (b) => join(b.home, '.claude', 'CLAUDE.md'), wiring: (b) => [claudeJson(b), settings(b), receipt(b)] },
    { args: ['codex'], remove: ['--remove'], file: (b) => join(b.home, '.codex', 'AGENTS.md'), wiring: (b) => [codexToml(b), codexReceipt(b)] },
    { args: ['claude-code', '--instructions-only'], remove: ['--no-instructions'], file: (b) => join(b.home, '.claude', 'CLAUDE.md'), wiring: (b) => [settings(b)] },
    { args: ['opencode'], remove: ['--remove'], file: (b) => join(b.home, '.config', 'opencode', 'AGENTS.md'), wiring: () => [] },
  ];
  const refuses = async (b: Box, args: string[], path: string, bytes: Buffer) => {
    for (const preview of [[], ['--dry-run']]) {
      const r = await setup(b, [...args, ...preview], env);
      same(path, bytes);
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr + r.stdout).toContain(`${path} is not UTF-8 text`);
      expect(r.stderr + r.stdout).toContain(ASKS);
    }
  };
  for (const { args, remove, file, wiring } of LANES) {
    for (const [encoding, encode] of ENCODINGS) test(`${args.join(' ')} leaves a ${encoding} file as it is and sets nothing up`, async () => {
      const b = box(), path = file(b);
      put(path, encode(TEXT));
      await refuses(b, args, path, encode(TEXT));
      expect(readdirSync(dirname(path))).toEqual([basename(path)]);
      expect(wiring(b).filter((p) => existsSync(p))).toEqual([]);
    }, 60_000);

    test(`${args.join(' ')} works on the file in UTF-8; ${remove.join(' ')} keeps one saved in another encoding since, and finishes once it is UTF-8 again`, async () => {
      const b = box(), path = file(b);
      put(path, TEXT);
      const done = await setup(b, args, env);
      expect(done.exitCode, done.stderr).toBe(0);
      const text = readFileSync(path, 'utf8'), wired = wiring(b).map((p) => readFileSync(p, 'utf8'));
      expect(text.startsWith(TEXT)).toBe(true);
      expect(text).toContain(BLOCK);
      for (const [, encode] of ENCODINGS) {
        writeFileSync(path, encode(text));
        await refuses(b, [...args, ...remove], path, encode(text));
      }
      expect(wiring(b).map((p) => readFileSync(p, 'utf8'))).toEqual(wired);
      writeFileSync(path, text);
      const removed = await setup(b, [...args, ...remove], env);
      expect(removed.exitCode, removed.stderr).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe(TEXT);
    }, 180_000);
  }

  test('--no-instructions still sets up beside a file that is not UTF-8, which it has no reason to write', async () => {
    const b = box(), path = join(b.home, '.claude', 'CLAUDE.md'), text = `${TEXT}<!-- gbrain:example -->\n<!-- gbrain:compiled-context:begin -->\n<!-- gbrain:compiled-context digest=sha256:0 -->\nnotes\n<!-- gbrain:compiled-context:end -->\n`;
    put(path, windows1252(text));
    const r = await setup(b, ['claude-code', '--no-instructions']);
    expect(r.exitCode, r.stderr).toBe(0);
    same(path, windows1252(text));
  }, 120_000);

  test('opencode --no-instructions names a file at its earlier config folder that it could not strip', async () => {
    const b = box(), path = join(b.root, 'a', 'opencode', 'AGENTS.md');
    put(path, TEXT);
    expect((await setup(b, ['opencode'], { XDG_CONFIG_HOME: join(b.root, 'a') })).exitCode).toBe(0);
    const bytes = windows1252(readFileSync(path, 'utf8'));
    put(path, bytes);
    const r = await setup(b, ['opencode', '--no-instructions'], { XDG_CONFIG_HOME: join(b.root, 'b') });
    same(path, bytes);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toContain(`${path} is not UTF-8 text`);
  }, 60_000);

  test('openclaw --voice-hint and hermes --skills-index-only refuse too, also when no brain-first block is wanted', async () => {
    const b = box(), agents = join(b.root, 'claw', 'AGENTS.md'), soul = join(b.root, 'hermes', 'SOUL.md');
    const pins = windows1252(`${TEXT}\n<!-- gbrain:skill-pins:begin -->\nnotes-example\n<!-- gbrain:skill-pins:end -->\n`);
    put(agents, windows1252(TEXT));
    put(soul, pins);
    await refuses(b, ['openclaw', '--instructions-only', '--no-instructions', '--voice-hint', '--workspace', dirname(agents)], agents, windows1252(TEXT));
    const r = await setup(b, ['hermes', '--skills-index-only', '--skill-loading', 'off'], { HERMES_HOME: dirname(soul) });
    same(soul, pins);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toContain(`${soul} is not UTF-8 text`);
  }, 60_000);

  for (const [name, text] of UTF8_FILES) test(`a UTF-8 file with ${name} keeps every byte through install and removal`, async () => {
    const b = box(), path = join(b.home, '.claude', 'CLAUDE.md');
    put(path, text);
    expect((await setup(b, ['claude-code', '--instructions-only'])).exitCode).toBe(0);
    expect(readFileSync(path).subarray(0, Buffer.byteLength(text)).equals(Buffer.from(text))).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain(BLOCK);
    expect((await setup(b, ['claude-code', '--instructions-only', '--remove'])).exitCode).toBe(0);
    same(path, Buffer.from(text));
  }, 120_000);
});

describe('gbrain bootstrap harness', () => {
  const URL = 'http://127.0.0.1:3131/mcp';
  /** Injected edges: no engine, network, claude or codex; settings, config and instruction files sit in one temp folder. */
  function machine(writeback: boolean, gbrainBin = '/opt/fake/gbrain') {
    const root = tempDir('gbrain-13615-harness-'), home = join(root, 'home'), out: string[] = [], err: string[] = [];
    mkdirSync(home);
    const known = new Set<string>(), registered = new Map<string, string>();
    const tokens = { minted: 0, revoked: 0 };
    const deps = {
      gbrainHome: join(home, '.gbrain'), isTTY: false, gbrainBin, userSettingsPath: join(root, 'claude', 'settings.json'), codexConfig: join(root, 'codex', 'config.toml'),
      opencodeConfig: join(root, 'opencode', 'opencode.jsonc'), detectClaude: () => true, detectCodex: () => true, detectOpencode: () => false, pgliteLiveServe: () => false,
      runner: async (argv: string[]) => {
        if (argv[2] === 'add') registered.set(argv[3]!, argv.find((a) => a.startsWith('http:'))!);
        if (argv[2] === 'remove') registered.delete(argv[3]!);
        const url = argv[2] === 'get' ? registered.get(argv[3]!) : undefined;
        return argv[2] === 'get' && !url ? { code: 1, stdout: '', stderr: 'No MCP server found' } : { code: 0, stdout: url ? `Scope: User\nType: http\nURL: ${url}` : '', stderr: '' };
      },
      fetchFn: (async () => new Response(JSON.stringify({ status: 'ok', version: VERSION, engine: 'postgres' }))) as unknown as typeof fetch,
      probeIdentity: async (_url: string, token: string) => (known.has(token) ? { ok: true, identity: 'brain "test"' } : { ok: false, reason: 'auth', message: 'HTTP 401' }),
      mint: async (o: { name: string; scopes: string[] }) => { const token = `gbrain_${String(++tokens.minted).repeat(64).slice(0, 64)}`; known.add(token); return { token, id: `${tokens.minted}1111111-1111-1111-1111-111111111111`, name: o.name, scopes: [...o.scopes] }; },
      revokeById: async () => { tokens.revoked++; return true; }, installSharedSkills: async () => ({ status: 'pending', reason: 'shared_skills_unsupported' }),
      resolveHookSource: async () => ({ source_id: 'default', grant: ['default'] }), loadFileConfig: () => ({ engine: 'pglite', memory: { auto_writeback: writeback ? 'salient' : 'off' } }),
      log: (l: string) => out.push(l), logError: (l: string) => err.push(l),
    } as unknown as HarnessDeps;
    const run = (fn: typeof applyHarness, ...args: string[]) => { out.length = 0; err.length = 0; return withEnv({ HOME: home, GBRAIN_HOME: home, CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined, GBRAIN_AGENT_INSTRUCTIONS: undefined }, () => fn(parseHarnessArgs(['--yes', '--url', URL, ...(args.length ? args : ['--no-hooks'])]), deps)); };
    /** The same machine after CODEX_HOME moved to a new, empty folder. */
    const moveCodex = () => { deps.codexConfig = join(root, 'codex-new', 'config.toml'); };
    return { run, moveCodex, out, err, root, home, tokens, registered, files: [join(root, 'claude', 'CLAUDE.md'), join(root, 'codex', 'AGENTS.md')], receipt: harnessReceiptPath(join(home, '.gbrain')) };
  }

  for (const writeback of [false, true]) for (const [encoding, encode] of ENCODINGS) {
    test(`with automatic capture ${writeback ? 'on' : 'off'}, install and --remove keep ${encoding} files, fail and name them; both work once they are UTF-8`, async () => {
      const m = machine(writeback);
      for (const path of m.files) put(path, encode(TEXT));
      const code = await m.run(applyHarness);
      for (const path of m.files) same(path, encode(TEXT));
      expect(code).toBe(1);
      for (const path of m.files) {
        expect(m.err.join('\n')).toContain(`${path} is not UTF-8 text`);
      }
      expect(m.out.join('\n')).not.toMatch(/instruction block installed in|brain-first block (appended to|in new file)/);

      for (const path of m.files) put(path, TEXT);
      expect(await m.run(applyHarness)).toBe(0);
      const installed = m.files.map((path) => readFileSync(path, 'utf8'));
      for (const text of installed) expect(text).toContain(BLOCK);

      m.files.forEach((path, i) => writeFileSync(path, encode(installed[i]!)));
      const removal = await m.run(removeHarness);
      m.files.forEach((path, i) => same(path, encode(installed[i]!)));
      expect(removal).toBe(1);
      expect(m.err.join('\n')).toContain(ASKS);
      expect(m.out.join('\n')).not.toMatch(/harness wiring fully removed|no ambient-writeback block in|no brain-first block in/);
      expect(existsSync(m.receipt)).toBe(true);

      m.files.forEach((path, i) => writeFileSync(path, installed[i]!));
      expect(await m.run(removeHarness)).toBe(0);
      for (const path of m.files) expect(readFileSync(path, 'utf8')).toBe(TEXT);
    }, 60_000);
  }

  for (const [encoding, encode] of ENCODINGS) test(`a refused refresh or removal beside a ${encoding} file mints and revokes no token and changes no file`, async () => {
    const m = machine(false), agents = m.files[1]!;
    for (const path of m.files) put(path, TEXT);
    expect(await m.run(applyHarness)).toBe(0);
    put(agents, encode(readFileSync(agents, 'utf8')));
    const refused = async (fn: typeof applyHarness) => {
      const files = contents(m.root), before = { ...m.tokens, urls: [...m.registered] };
      expect(await m.run(fn)).toBe(1);
      expect(contents(m.root)).toEqual(files);
      expect({ ...m.tokens, urls: [...m.registered] }).toEqual(before);
      expect(m.err.join('\n')).toContain(`${agents} is not UTF-8 text`);
    };
    await refused(applyHarness);
    await refused(removeHarness);
  }, 60_000);

  for (const [encoding, encode] of ENCODINGS) test(`--no-instructions beside a ${encoding} file wires no per-turn hook for Codex`, async () => {
    const m = machine(false, box().bin), agents = m.files[1]!, codex = join(m.root, 'codex');
    put(agents, TEXT);
    expect(await m.run(applyHarness, '--harness', 'codex', '--no-hooks')).toBe(0);
    put(agents, encode(readFileSync(agents, 'utf8')));
    const files = contents(codex);
    expect(await m.run(applyHarness, '--harness', 'codex', '--no-instructions', '--no-capture')).toBe(1);
    expect(contents(codex)).toEqual(files);
    // The same opt-out when the file is saved in another encoding after that check: the old record is not taken for a yes.
    await withEnv({ HOME: m.home, GBRAIN_HOME: m.home }, () => writeHarnessTurnHooks({ hosts: ['codex'], claudeHooksWired: false, noHooks: false, optOut: true, gbrainBin: box().bin,
      userSettingsPath: join(m.root, 'claude', 'settings.json'), codexConfig: join(codex, 'config.toml'), log: () => {}, logError: () => {} }));
    expect(contents(codex)).toEqual(files);
  }, 60_000);

  for (const [encoding, encode] of ENCODINGS) test(`a file at an earlier Codex folder in ${encoding} is found before a token changes, on an opt-out and for the capture block`, async () => {
    for (const writeback of [false, true]) {
      const m = machine(writeback), earlier = m.files[1]!;
      put(earlier, TEXT);
      expect(await m.run(applyHarness, '--harness', 'codex', '--no-hooks')).toBe(0);
      put(earlier, encode(readFileSync(earlier, 'utf8')));
      m.moveCodex();
      const files = contents(m.root), before = { ...m.tokens };
      expect(await m.run(applyHarness, '--harness', 'codex', '--no-hooks', ...(writeback ? [] : ['--no-instructions']))).toBe(1);
      expect(contents(m.root)).toEqual(files);
      expect({ ...m.tokens }).toEqual(before);
      expect(m.err.join('\n')).toContain(`${earlier} is not UTF-8 text`);
    }
  }, 60_000);

  test('the capture block is not written into a file whose only unreadable byte is inside the old block', () => {
    const path = join(tempDir('gbrain-13615-capture-'), 'CLAUDE.md'), bytes = windows1252('# Rules\n\n<!-- gbrain:ambient-writeback:begin -->\ncafé\n<!-- gbrain:ambient-writeback:end -->\n');
    put(path, bytes);
    expect(() => installAmbientWritebackBlockAt(path, 'new text')).toThrow('is not UTF-8 text');
    same(path, bytes);
  });

  for (const [name, text] of UTF8_FILES) test(`UTF-8 files with ${name} keep every byte`, async () => {
    const m = machine(true);
    for (const path of m.files) put(path, text);
    expect(await m.run(applyHarness)).toBe(0);
    for (const path of m.files) expect(readFileSync(path).subarray(0, Buffer.byteLength(text)).equals(Buffer.from(text))).toBe(true);
    expect(await m.run(removeHarness)).toBe(0);
    for (const path of m.files) same(path, Buffer.from(text));
  }, 60_000);
});

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('people/ada-example', { type: 'note', title: 'Ada Example', compiled_truth: 'A collaborator profile used by the compile fixtures.' });
}, 120_000);
afterAll(async () => { await engine.disconnect(); });
const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => { while (spies.length) spies.pop()!.mockRestore(); });
/** Runs `gbrain compile-context` in a new folder. */
function compileWorkspace() {
  const cwd = tempDir('gbrain-13615-compile-'), home = tempDir('gbrain-13615-home-');
  const run = async (...args: string[]) => {
    const text: string[] = [];
    const take = ((c: unknown) => { text.push(String(c)); return true; }) as typeof process.stdout.write;
    spies.push(spyOn(process.stdout, 'write').mockImplementation(take), spyOn(process.stderr, 'write').mockImplementation(take));
    const code = await withEnv({ HOME: home, GBRAIN_HOME: home, CODEX_HOME: join(cwd, 'codex'), GBRAIN_SOURCE: undefined }, () => runCompileContext(engine, args, { cwd }));
    while (spies.length) spies.pop()!.mockRestore();
    return { code, text: text.join('') };
  };
  return { cwd, run };
}

describe('gbrain compile-context', () => {
  for (const [target, name] of [['codex', 'AGENTS.md'], ['codex-global', 'codex/AGENTS.md']] as const) {
    for (const [encoding, encode] of ENCODINGS) test(`--target ${target} leaves a ${encoding} file as it is, says so, and writes it once it is UTF-8`, async () => {
      const { cwd, run } = compileWorkspace(), path = join(cwd, name), bytes = encode(TEXT);
      put(path, bytes);
      const before = listed(cwd);
      const refused = await run('--target', target);
      same(path, bytes);
      expect(listed(cwd)).toEqual(before);
      expect(refused.code).toBe(2);
      expect(refused.text).toContain(`${path} is not UTF-8 text`);
      expect(refused.text).toContain(ASKS);
      expect(refused.text).not.toContain('compile-context: wrote');
      put(path, TEXT);
      expect((await run('--target', target)).code).toBe(0);
      const text = readFileSync(path, 'utf8');
      expect(text.startsWith(TEXT)).toBe(true);
      if (target !== 'codex-global') return;
      put(path, encode(text));
      const kept = await run('--target', target, '--remove-core');
      same(path, encode(text));
      expect(kept.code).toBe(2);
      expect(kept.text).toContain(ASKS);
    }, 60_000);
    for (const [kind, text] of UTF8_FILES) test(`--target ${target} keeps every byte of a UTF-8 file with ${kind}`, async () => {
      const { cwd, run } = compileWorkspace(), path = join(cwd, name);
      put(path, text);
      expect((await run('--target', target)).code).toBe(0);
      expect(readFileSync(path).subarray(0, Buffer.byteLength(text)).equals(Buffer.from(text))).toBe(true);
      expect(readFileSync(path, 'utf8')).toContain('compiled-context');
    }, 60_000);
  }
});

describe('gbrain compile-context where the text it would write holds none of the unreadable letters', () => {
  test('--remove-core keeps a note between a stray marker and the block', async () => {
    const { cwd, run } = compileWorkspace(), path = join(cwd, 'codex', 'AGENTS.md');
    const bytes = windows1252('# Rules\n<!-- gbrain:compiled-context:begin -->\nMy café note\n<!-- gbrain:compiled-context:begin -->\nold\n<!-- gbrain:compiled-context:end -->\n');
    put(path, bytes);
    const r = await run('--target', 'codex-global', '--remove-core');
    same(path, bytes);
    expect(r.code).toBe(2);
    expect(r.text).toContain(`${path} is not UTF-8 text`);
  }, 60_000);

  for (const [encoding, encode] of ENCODINGS) test(`--out does not replace a ${encoding} CLAUDE.md`, async () => {
    const { cwd, run } = compileWorkspace(), path = join(cwd, 'CLAUDE.md');
    put(path, encode(TEXT));
    const r = await run('--target', 'claude-code', '--out', 'CLAUDE.md');
    same(path, encode(TEXT));
    expect(r.code).toBe(2);
    expect(r.text).toContain(ASKS);
  }, 60_000);
});

describe('gbrain bootstrap contract --repair', () => {
  const repair = (ws: string, home: string) => runCli(['bootstrap', 'contract', '--repair', '--workspace', ws], { home });
  for (const [encoding, encode] of ENCODINGS) test(`leaves a ${encoding} AGENTS.md as it is and takes no backup`, async () => {
    const ws = tempDir('gbrain-13615-contract-'), home = tempDir('gbrain-13615-home-'), path = join(ws, 'AGENTS.md'), bytes = encode(TEXT);
    put(path, bytes);
    const refused = await repair(ws, home);
    same(path, bytes);
    expect(listed(ws).filter((p) => p !== 'AGENTS.md' && p.includes('AGENTS.md'))).toEqual([]);
    expect(existsSync(join(ws, '.gbrain-bootstrap-backups'))).toBe(false);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr + refused.stdout).toContain(`${path} is not UTF-8 text`);
    expect(refused.stderr + refused.stdout).toContain(ASKS);
    put(path, TEXT);
    const done = await repair(ws, home);
    expect(done.exitCode, done.stderr).toBe(0);
    expect(readFileSync(path, 'utf8')).toContain('gbrain:writeback-contract:begin');
  }, 60_000);
  for (const [name, text] of UTF8_FILES) test(`backs up a UTF-8 AGENTS.md with ${name} byte for byte and keeps its text`, async () => {
    const ws = tempDir('gbrain-13615-contract-'), home = tempDir('gbrain-13615-home-'), path = join(ws, 'AGENTS.md');
    put(path, text);
    const done = await repair(ws, home);
    expect(done.exitCode, done.stderr).toBe(0);
    same(JSON.parse(done.stdout).backupPath, Buffer.from(text));
    expect(readFileSync(path).subarray(0, Buffer.byteLength(text)).equals(Buffer.from(text))).toBe(true);
  }, 60_000);
});

describe('the shared block writers', () => {
  const env = (home: string) => ({ HOME: home, GBRAIN_HOME: home });
  for (const [encoding, encode] of ENCODINGS) test(`gbrain connect --harness refuses beside a ${encoding} instruction file and changes nothing, on install and on removal`, async () => {
    const root = tempDir('gbrain-13615-connect-'), configPath = join(root, 'config.toml'), path = join(root, 'AGENTS.md');
    const credentials = { version: 1, issuer_url: 'https://brain.example.com', mcp_url: 'https://brain.example.com/mcp', client_id: 'gbrain_cl_example', access_token: 'gbrain_at_example', expires_at: Math.floor(Date.now() / 1000) + 3600, harness: 'codex' } as unknown as HarnessCredentials;
    const connect = (remove: boolean) => withEnv(env(root), () => installHarnessConnection(credentials, { harness: 'codex', configPath, credentialsFile: join(root, 'handoff.json'), remove }));
    const refused = async (remove: boolean) => {
      const files = contents(root);
      const error = await connect(remove).then(() => null, (e: Error) => e);
      expect(contents(root)).toEqual(files);
      expect(error?.message).toContain(`${path} is not UTF-8 text`);
      expect(error?.message).toContain(ASKS);
    };
    put(path, encode(TEXT));
    await refused(false);
    put(path, TEXT);
    await connect(false);
    put(path, encode(readFileSync(path, 'utf8')));
    await refused(true);
  }, 60_000);

  for (const [encoding, encode] of ENCODINGS) test(`gbrain connect --install refuses beside a ${encoding} AGENTS.md before it registers anything`, async () => {
    const b = box(), path = join(b.home, '.codex', 'AGENTS.md'), calls = join(b.root, 'codex-calls'), codex = join(b.root, 'bin', 'codex');
    writeFileSync(codex, `#!/bin/sh\necho "$@" >> '${calls}'\n[ "$2" = get ] && exit 1\nexit 0\n`);
    chmodSync(codex, 0o755);
    put(path, encode(TEXT));
    const r = await runCli(['connect', 'http://127.0.0.1:9/mcp', '--agent', 'codex', '--install', '--yes', '--token', 'gbrain_example'], { env: { ...CLEAN, ...env(b.home), PATH: `${dirname(codex)}:${process.env.PATH}` } });
    same(path, encode(TEXT));
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(`${path} is not UTF-8 text`);
    expect(existsSync(calls)).toBe(false);
    expect(readdirSync(dirname(path))).toEqual(['AGENTS.md']);
  }, 60_000);

  for (const [encoding, encode] of ENCODINGS) test(`a ${encoding} file is refused in a preview, on install and on removal, and its record stays`, () => {
    const root = tempDir('gbrain-13615-block-'), path = join(root, 'CLAUDE.md');
    const sync = (dryRun: boolean) => syncBrainFirst({ target: brainFirstTargetAt('claude-code', path), access: { kind: 'mcp', server: 'gbrain' }, decision: { value: 'accepted', source: 'flag' }, writer: 'test', dryRun });
    const remove = (dryRun: boolean) => removeBrainFirst({ harness: 'claude-code', path, dryRun });
    const kept = { action: 'preserve', detail: expect.stringContaining(ASKS) };
    return withEnv(env(root), () => {
      put(path, encode(TEXT));
      const written = sync(false);
      same(path, encode(TEXT));
      expect(written).toMatchObject(kept);
      expect(sync(true)).toMatchObject(kept);
      expect(remove(false).action).toBe('skip');
      put(path, TEXT);
      expect(sync(false).action).toBe('write');
      const text = readFileSync(path, 'utf8');
      put(path, encode(text));
      const removed = remove(false);
      same(path, encode(text));
      expect(removed).toMatchObject(kept);
      expect(remove(true)).toMatchObject(kept);
      put(path, text);
      expect(remove(false).action).toBe('remove');
      expect(readFileSync(path, 'utf8')).toBe(TEXT);
    });
  });
});
