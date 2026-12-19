/**
 * Re-running `gbrain init` keeps the brain config.json already names, as
 * `init --force` (#3753) and `init --non-interactive` already do: plain
 * `init` keeps a configured postgres brain, and `init --pglite` keeps a
 * configured PGLite brain at its own database_path.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: plain `gbrain init` (and the same with --json, --search-mode or
 *    --embedding-model) on a home whose config.json names a postgres brain
 *    dials that brain; it never rewrites config.json to engine=pglite, never
 *    drops database_url and never creates GBRAIN_HOME/.gbrain/brain.pglite.
 *    `gbrain init --pglite` on a PGLite brain kept at a non-default path
 *    keeps that path. An explicit --pglite still switches a postgres config,
 *    and --path still names another PGLite brain.
 * 2. Fails when: the postgres preservation in src/commands/init.ts is limited
 *    to --force again, so plain init takes the PGLite default branch, saves
 *    engine=pglite with a new empty brain.pglite and deletes database_url
 *    (exit 0, "status":"success","engine":"pglite" under --json); or when the
 *    PGLite branch drops the configured database_path under --pglite and
 *    creates a new empty brain at GBRAIN_HOME/.gbrain/brain.pglite.
 * 3. Existing coverage: test/init-force-engine-preservation.test.ts seeds a
 *    postgres config only with --force or --non-interactive, and a PGLite
 *    config only with --non-interactive; plain init is covered there for a
 *    rust config only.
 * 4. Seams: none. Real CLI subprocess with a hermetic GBRAIN_HOME. The
 *    preserved URL points at a closed loopback port, so the connect fails
 *    fast after the routing decision under test; initPostgres rewrites
 *    config.json only after a successful connect.
 */

import { describe, test as testRaw, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A PGLite cold start + initSchema in the subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 120_000);
}

const REPO_ROOT = join(import.meta.dir, '..');

// Closed loopback port: connection refused at once, no network dependence.
const PRESERVED_URL = 'postgresql://gbrain:gbrain@127.0.0.1:9/gbrain_preserved';

async function runCli(
  args: string[],
  opts: { gbrainHome: string; cwd: string },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(['bun', 'run', join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
    // Minimal env: an ambient DATABASE_URL or provider key would change init's routing.
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GBRAIN_HOME: opts.gbrainHome },
    cwd: opts.cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** A hermetic GBRAIN_HOME (a PARENT dir: configDir() appends .gbrain) holding `config`, and an empty cwd. */
function withHome(config: (home: string) => Record<string, unknown>, fn: (home: string, cwd: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-init-rerun-home-'));
    const cwd = mkdtempSync(join(tmpdir(), 'gbrain-init-rerun-cwd-'));
    try {
      mkdirSync(join(home, '.gbrain'));
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config(home), null, 2));
      await fn(home, cwd);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

const postgresConfig = () => ({ engine: 'postgres', database_url: PRESERVED_URL, schema_pack: 'gbrain-base-v2' });
const customPglitePath = (home: string) => join(home, 'brains', 'work.pglite');
const pgliteConfig = (home: string) => ({ engine: 'pglite', database_path: customPglitePath(home), schema_pack: 'gbrain-base-v2' });

function readConfig(home: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf-8'));
}

function expectPostgresKept(home: string, stderr: string): void {
  const cfg = readConfig(home);
  expect({ engine: cfg.engine, database_url: cfg.database_url, database_path: cfg.database_path })
    .toEqual({ engine: 'postgres', database_url: PRESERVED_URL, database_path: undefined });
  expect(existsSync(join(home, '.gbrain', 'brain.pglite'))).toBe(false);
  expect(stderr).toMatch(/postgres engine preserved/);
}

describe('init with no engine flag and no --force keeps a configured postgres brain', () => {
  test('gbrain init --no-embedding', withHome(postgresConfig, async (home, cwd) => {
    const r = await runCli(['init', '--no-embedding'], { gbrainHome: home, cwd });
    expectPostgresKept(home, r.stderr);
  }));

  test('gbrain init --json --no-embedding does not report a new pglite brain', withHome(postgresConfig, async (home, cwd) => {
    const r = await runCli(['init', '--json', '--no-embedding'], { gbrainHome: home, cwd });
    expectPostgresKept(home, r.stderr);
    expect(r.stdout).not.toMatch(/"engine":\s*"pglite"/);
  }));

  test('gbrain init --search-mode balanced --no-embedding', withHome(postgresConfig, async (home, cwd) => {
    const r = await runCli(['init', '--search-mode', 'balanced', '--no-embedding'], { gbrainHome: home, cwd });
    expectPostgresKept(home, r.stderr);
  }));

  test('gbrain init --embedding-model voyage:voyage-4 --embedding-dimensions 1024 --skip-embed-check', withHome(postgresConfig, async (home, cwd) => {
    const r = await runCli(
      ['init', '--embedding-model', 'voyage:voyage-4', '--embedding-dimensions', '1024', '--skip-embed-check'],
      { gbrainHome: home, cwd },
    );
    expectPostgresKept(home, r.stderr);
  }));

  test('control: an explicit --pglite still switches engines', withHome(postgresConfig, async (home, cwd) => {
    const r = await runCli(['init', '--pglite', '--no-embedding'], { gbrainHome: home, cwd });
    expect(r.exitCode).toBe(0);
    expect(r.stderr).not.toMatch(/postgres engine preserved/);
    expect(readConfig(home).engine).toBe('pglite');
  }));
});

describe('init --pglite keeps a configured PGLite brain at its own path', () => {
  test('gbrain init --pglite --no-embedding', withHome(pgliteConfig, async (home, cwd) => {
    const r = await runCli(['init', '--pglite', '--no-embedding'], { gbrainHome: home, cwd });
    expect(r.exitCode).toBe(0);
    const cfg = readConfig(home);
    expect({ engine: cfg.engine, database_path: cfg.database_path }).toEqual({ engine: 'pglite', database_path: customPglitePath(home) });
    expect(existsSync(customPglitePath(home))).toBe(true);
    expect(existsSync(join(home, '.gbrain', 'brain.pglite'))).toBe(false);
  }));

  test('control: --path still names another PGLite brain', withHome(pgliteConfig, async (home, cwd) => {
    const other = join(home, 'brains', 'other.pglite');
    const r = await runCli(['init', '--pglite', '--no-embedding', '--path', other], { gbrainHome: home, cwd });
    expect(r.exitCode).toBe(0);
    expect(readConfig(home).database_path).toBe(other);
    expect(existsSync(other)).toBe(true);
  }));
});
