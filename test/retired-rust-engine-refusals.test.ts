/**
 * A brain whose config names the retired first Rust engine, through the real CLI.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: every way in refuses with `rust_engine_retired`, names the export guide, leaves the brain folder and the config's
 *    engine as they were, and never opens or creates a PGLite or Postgres brain instead, also when the environment names a database.
 * 2. Credible regressions: a config read that falls back to PGLite or to DATABASE_URL, so a user's notes seem gone and new ones go to
 *    an empty brain; `init` or an upgrade rewriting the config, so the old folder can no longer be found.
 * 3. Why not already covered: engine-status.test.ts covers `engine status --probe` only.
 * 4. Production seam: none.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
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
