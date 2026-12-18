/**
 * A relative PGLite path given to `gbrain init --path`, `gbrain config set
 * database_path` or `gbrain mounts add --db-path` is saved as an absolute
 * path, resolved against the directory the command ran in.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: config.json and mounts.json name the PGLite brain the user
 *    pointed at, wherever later commands run. A page written from one
 *    directory is read from another; no command creates a second, empty
 *    brain under its own working directory.
 * 2. Fails when: init, `config set database_path` or `mounts add --db-path`
 *    store the path as typed. Every command then opens it against its own
 *    cwd: from any other directory `gbrain get` answers page_not_found and a
 *    new brain appears under that directory (an MCP client's `gbrain serve`
 *    starts in its own cwd, so it reads and writes that other brain).
 * 3. Existing coverage: test/init-first-value.test.ts runs init with a
 *    relative --path and checks the first run in the same directory only;
 *    test/mounts-cli.test.ts and test/config-db-plane.serial.test.ts pass
 *    absolute paths only.
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME and two
 *    working directories; parseAddArgs through the module's __testing export.
 */

import { describe, test as testRaw, expect } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { __testing as mounts } from '../src/commands/mounts.ts';

// A PGLite cold start + initSchema in the subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 180_000);
}

const REPO_ROOT = join(import.meta.dir, '..');

async function runCli(args: string[], opts: { home: string; cwd: string; stdin?: string }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(['bun', 'run', join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
    // Minimal env: an ambient DATABASE_URL or provider key would change the routing.
    env: { PATH: process.env.PATH, HOME: opts.home, GBRAIN_HOME: opts.home },
    cwd: opts.cwd,
    stdin: opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin]),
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

/** A hermetic home and two working directories, a and b (real paths: getcwd() resolves symlinks). */
function withDirs(fn: (d: { home: string; a: string; b: string }) => Promise<void>): () => Promise<void> {
  return async () => {
    const dirs = [0, 1, 2].map(i => realpathSync(mkdtempSync(join(tmpdir(), `gbrain-pglite-relpath-${i}-`))));
    try {
      await fn({ home: dirs[0]!, a: dirs[1]!, b: dirs[2]! });
    } finally {
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    }
  };
}

const readConfig = (home: string) => JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf-8'));

describe('a relative PGLite path is saved resolved against the directory the command ran in', () => {
  test('gbrain init --path: a page written from one directory is read from another', withDirs(async ({ home, a, b }) => {
    const init = await runCli(['init', '--pglite', '--no-embedding', '--path', 'brains/work.pglite'], { home, cwd: a });
    expect(init.exitCode, init.stderr).toBe(0);
    expect(readConfig(home).database_path).toBe(join(a, 'brains', 'work.pglite'));

    const put = await runCli(['put', 'people/alice-example', '--content-origin', 'user_said'],
      { home, cwd: a, stdin: '---\ntitle: Alice Example\ntype: person\n---\nAlice Example.\n' });
    expect(put.exitCode, put.stderr).toBe(0);

    const get = await runCli(['get', 'people/alice-example'], { home, cwd: b });
    expect(get.exitCode, get.stderr).toBe(0);
    expect(get.stdout).toContain('Alice Example.');
    expect(existsSync(join(b, 'brains'))).toBe(false);
  }));

  test('gbrain config set database_path', withDirs(async ({ home, a }) => {
    const r = await runCli(['config', 'set', 'database_path', 'brains/moved.pglite'], { home, cwd: a });
    expect(r.exitCode, r.stderr).toBe(0);
    const saved = join(a, 'brains', 'moved.pglite');
    expect(readConfig(home)).toMatchObject({ engine: 'pglite', database_path: saved });
    expect(r.stdout).toContain(`Set database_path = ${saved}`);
  }));

  test('gbrain mounts add --db-path, as --path already was', () => {
    const parsed = mounts.parseAddArgs(['work', '--path', 'clones/work', '--db-path', 'clones/work/.gbrain/brain.pglite']);
    expect(parsed.path).toBe(resolve('clones/work'));
    expect(parsed.database_path).toBe(resolve('clones/work/.gbrain/brain.pglite'));
  });

  test('control: an absolute path is saved unchanged', () => {
    expect(mounts.parseAddArgs(['work', '--path', '/tmp/x', '--db-path', '/tmp/x/.pg']).database_path).toBe('/tmp/x/.pg');
  });
});
