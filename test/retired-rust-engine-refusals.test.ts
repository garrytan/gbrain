/**
 * A brain whose config names the retired first Rust engine, through the real CLI.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: every way in refuses with `rust_engine_retired`, names the export guide, leaves the brain folder and the config's
 *    engine as they were, and never opens or creates a PGLite or Postgres brain instead, also when the environment names a database.
 *    An addon file an older release left on the machine is never opened, in any place the loader looked.
 *    A PGLite or Postgres brain, shadow mode still on or not, is told how to turn it off, and never to run `gbrain init`.
 * 2. Credible regressions: a config read that falls back to PGLite or to DATABASE_URL, so a user's notes seem gone and new ones go to
 *    an empty brain; `init` or an upgrade rewriting the config, so the old folder can no longer be found.
 * 3. Why not already covered: engine-status.test.ts covers `engine status --probe` only.
 * 4. Production seam: none.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { shadowBrainKey } from '../src/commands/shadow-home.ts';
import type { EngineConfig } from '../src/core/types.ts';
import { VERSION } from '../src/version.ts';
import { runCli } from './helpers/cli-spawn.ts';

const FIXTURES = join(import.meta.dir, 'fixtures', 'old-rust-brains');
let home: string;
let brain: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-retired-rust-'));
  brain = join(home, '.gbrain', 'brain.rust');
  mkdirSync(brain, { recursive: true });
  writeFileSync(join(brain, 'FORMAT'), JSON.stringify({ format_version: 25, schema_version: 1, brain_id: 'b' }));
  writeFileSync(join(brain, 'records.redb'), gunzipSync(readFileSync(join(FIXTURES, 'v0.60.881.0-brain-format25.gz'))));
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: brain }));
  mkdirSync(join(home, 'notes'));
  writeFileSync(join(home, 'notes', 'a.md'), '# A\n');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const brainFiles = (): string[] => readdirSync(brain).sort().map(f => `${f} ${statSync(join(brain, f)).mtimeMs} ${createHash('sha256').update(readFileSync(join(brain, f))).digest('hex')}`);
const config = (): Record<string, unknown> => JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8'));
/** Port 1 refuses every connection, so a command that turned to this database would say so instead of refusing. */
const ELSEWHERE = { GBRAIN_DATABASE_URL: 'postgresql://postgres@127.0.0.1:1/elsewhere' };

async function refuses(args: string[], env: Record<string, string> = {}): Promise<void> {
  const before = brainFiles(), { engine, database_path } = config();
  const run = await runCli(args, { home, cwd: home, env, timeoutMs: 60_000 }), said = run.stdout + run.stderr, name = args.join(' ');
  expect(run.exitCode, `${name}: ${said}`).toBe(1);
  expect(said, name).toContain('rust_engine_retired');
  expect(said, name).toContain('recover-old-rust-brain.md');
  expect(said, name).not.toContain('127.0.0.1:1');
  expect(brainFiles(), name).toEqual(before);
  expect(config(), name).toMatchObject({ engine, database_path });
  expect(readdirSync(join(home, '.gbrain')).filter(f => f.includes('pglite')), name).toEqual([]);
}

describe('a config that names the retired Rust engine', () => {
  test('init without an engine flag keeps the config', async () => {
    for (const args of [['init'], ['init', '--json'], ['init', '--non-interactive']]) await refuses(args);
  }, 120_000);

  for (const [name, commands] of Object.entries({
    'reads and writes': [['search', 'x'], ['put', 'notes/a', '--content', 'x'], ['import', 'notes'], ['config', 'set', 'search.mode', 'x']],
    'sync, serve and unattended work': [['sync'], ['sync', '--all'], ['serve'], ['autopilot', '--once'], ['dream'], ['jobs', 'work']],
    'moves and migrations': [['migrate', '--to', 'pglite'], ['apply-migrations', '--yes']],
  })) test(`${name} refuse, also with a database named in the environment`, async () => {
    for (const args of commands) { await refuses(args); await refuses(args, ELSEWHERE); }
  }, 240_000);

  test('backup create, verify-store and a restore of a Rust backup refuse and write nothing', async () => {
    const archive = join(home, 'rust.backup'), into = join(home, 'restored'), out = join(home, 'new.backup');
    writeFileSync(archive, gunzipSync(readFileSync(join(FIXTURES, 'v0.60.881.0-backup.gz'))));
    await refuses(['backup', 'create', '--output', out]);
    await refuses(['backup', 'verify-store', archive]);
    await refuses(['backup', 'restore', archive, '--into', into]);
    expect([existsSync(into), existsSync(out)]).toEqual([false, false]);
  }, 120_000);

  test('the engine commands only the Rust engine had refuse', async () => {
    for (const args of [['engine', 'install', 'rust'], ['engine', 'swap'], ['engine', 'shadow', 'seed'], ['engine', 'shadow', 'status']]) await refuses(args);
  }, 120_000);

  test('an upgrade warns, succeeds, and leaves the brain and the config\'s engine as they were', async () => {
    const before = brainFiles();
    const run = await runCli(['post-upgrade'], { home, cwd: home, timeoutMs: 60_000 });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toContain('The first Rust engine is retired');
    expect(run.stderr).toContain('gbrain init --pglite');
    expect(brainFiles()).toEqual(before);
    expect(config()).toMatchObject({ engine: 'rust', database_path: brain });
  }, 120_000);

  test('doctor reports it and changes nothing in the brain', async () => {
    const before = brainFiles();
    const run = await runCli(['doctor', '--json'], { home, cwd: home, env: ELSEWHERE, timeoutMs: 60_000 });
    expect(run.exitCode, run.stderr).toBe(1);
    expect(run.stdout).toContain('The first Rust engine is retired');
    expect(brainFiles()).toEqual(before);
  }, 120_000);

  test('an engine flag on init sets up a new brain and leaves the old folder alone', async () => {
    const before = brainFiles();
    const run = await runCli(['init', '--pglite', '--no-embedding', '--json'], { home, cwd: home, timeoutMs: 110_000 });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(config().engine).toBe('pglite');
    expect(config().database_path).not.toBe(brain);
    expect(brainFiles()).toEqual(before);
  }, 120_000);
});

describe('a PGLite or Postgres brain is never told to set up another one', () => {
  const COMMANDS = [['post-upgrade'], ['engine', 'shadow', 'status'], ['engine', 'shadow', 'status', '--json'], ['engine', 'shadow', 'seed'], ['engine', 'install', 'rust'], ['engine', 'swap'], ['backup', 'verify-store', 'x']];
  for (const [name, own] of Object.entries({
    PGLite: { engine: 'pglite', database_path: '/nowhere/my-brain' },
    Postgres: { engine: 'postgres', database_url: 'postgresql://postgres@127.0.0.1:1/my_brain' },
  })) test(name, async () => {
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(own));
    const shadow = join(home, '.gbrain', 'shadow', shadowBrainKey(own as EngineConfig)!);
    mkdirSync(shadow, { recursive: true });
    writeFileSync(join(shadow, 'state.json'), JSON.stringify({ version: 1, enabled: true }));
    for (const args of COMMANDS) {
      const run = await runCli(args, { home, cwd: home, timeoutMs: 60_000 }), said = run.stdout + run.stderr;
      const about = said.split('\n').filter(line => /Rust|shadow|init/.test(line)).join('\n');
      expect(about, args.join(' ')).toContain('gbrain engine shadow stop');
      expect(about, args.join(' ')).not.toMatch(/gbrain init(?! --migrate-only)/); // that one repairs the schema of the same brain
      expect(config(), args.join(' ')).toMatchObject(own);
    }
  }, 240_000);
});

/**
 * The places the engine's loader looked for its addon. Each one is a named pipe here: whoever opens it waits for ever, so a command
 * that reads, hashes or loads one runs into its time limit. The release that wrote them can be an old one or, by chance, this one.
 */
describe.skipIf(process.platform === 'win32')('an addon file left by an older release is never opened', () => {
  const pipe = (...path: string[]): string => { const file = join(home, ...path); mkdirSync(join(file, '..'), { recursive: true }); expect(spawnSync('mkfifo', [file]).status).toBe(0); return file; };
  const leftovers = (): { files: string[]; env: Record<string, string> } => {
    const target = `${process.platform}-${process.arch}${process.platform === 'linux' ? '-glibc' : ''}`, rust = ['.gbrain', 'engines', 'rust'], override = pipe('addon', `gbrain_engine.${target}.node`);
    const files = [override, ...[...new Set(['0.60.784.0', '0.60.881.0', VERSION])].flatMap(version => [pipe(...rust, `manifest-${version}.json`), pipe(...rust, version, `${target}-${'a'.repeat(64)}.node`)])];
    return { files, env: { GBRAIN_RUST_ENGINE_ADDON: override } };
  };
  const still = (files: string[]): boolean[] => files.map(file => statSync(file).isFIFO());

  test('by a brain whose config names the Rust engine', async () => {
    const { files, env } = leftovers();
    for (const args of [['search', 'x'], ['serve'], ['engine', 'install', 'rust'], ['engine', 'shadow', 'status'], ['engine', 'swap'], ['backup', 'create', '--output', join(home, 'b')]]) await refuses(args, env);
    for (const args of [['engine', 'status', '--json'], ['doctor', '--json'], ['post-upgrade']]) expect([0, 1], args.join(' ')).toContain((await runCli(args, { home, cwd: home, env, timeoutMs: 60_000 })).exitCode);
    expect(still(files)).toEqual(files.map(() => true));
  }, 240_000);

  test('by a PGLite brain, which works as before', async () => {
    const { files, env } = leftovers();
    rmSync(join(home, '.gbrain', 'config.json'));
    for (const args of [['init', '--pglite', '--no-embedding'], ['import', 'notes', '--no-embed'], ['search', 'A'], ['engine', 'status', '--json'], ['engine', 'shadow', 'stop']]) { const run = await runCli(args, { home, cwd: home, env, timeoutMs: 110_000 }); expect(run.exitCode, `${args.join(' ')}: ${run.stderr}`).toBe(0); }
    for (const args of [['doctor', '--json'], ['post-upgrade']]) expect([0, 1], args.join(' ')).toContain((await runCli(args, { home, cwd: home, env, timeoutMs: 110_000 })).exitCode);
    expect(still(files)).toEqual(files.map(() => true));
  }, 400_000);
});
