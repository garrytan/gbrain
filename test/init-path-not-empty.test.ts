/**
 * `gbrain init --path <DIR>` refuses a folder that already holds files other than a PGLite database.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: a notes folder passed as --path (the flag `gbrain sources add --path` takes for notes) is left as
 *    it was: exit 2 (`invalid_params`, `reason: path_not_empty` under --json), the folder's entries unchanged, no
 *    config.json written. A new or empty folder, one holding only OS litter (.DS_Store), and a folder that already
 *    holds a brain are accepted as before.
 * 2. Fails when: init hands such a folder to PGLite, whose initdb writes PG_VERSION, base/, global/, pg_wal/,
 *    postgresql.conf and the rest of a data directory among the user's files and exits 0.
 * 3. Existing coverage: init tests pass --path for new folders only (init-first-value, init-force-engine-preservation).
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME.
 */

import { describe, test as testRaw, expect } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// PGLite cold start + initSchema in the subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 180_000);
}

const REPO_ROOT = join(import.meta.dir, '..');

async function runCli(args: string[], home: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(['bun', 'run', join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
    // Minimal env: an ambient DATABASE_URL or provider key would change init's routing.
    env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home },
    cwd: home,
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

function withHome(fn: (home: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-init-path-'));
    try { await fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
  };
}

function notesFolder(home: string): string {
  const notes = join(home, 'notes');
  mkdirSync(join(notes, 'people'), { recursive: true });
  writeFileSync(join(notes, 'idea.md'), '# Idea\n\nKeep me.\n');
  writeFileSync(join(notes, 'people', 'alice-example.md'), '# Alice Example\n');
  return notes;
}

describe('init --path refuses a folder of other files', () => {
  test('a notes folder: exit 2, the folder unchanged, no config written', withHome(async (home) => {
    const notes = notesFolder(home);
    const before = readdirSync(notes).sort();
    const r = await runCli(['init', '--pglite', '--no-embedding', '--path', notes], home);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain('not a gbrain database');
    expect(r.stderr).toContain('gbrain sources add');
    expect(readdirSync(notes).sort()).toEqual(before);
    expect(readFileSync(join(notes, 'idea.md'), 'utf-8')).toBe('# Idea\n\nKeep me.\n');
    expect(existsSync(join(home, '.gbrain', 'config.json'))).toBe(false);
  }));

  test('--json: one error document with reason path_not_empty', withHome(async (home) => {
    const notes = notesFolder(home);
    const r = await runCli(['init', '--pglite', '--no-embedding', '--json', '--path', notes], home);
    expect(r.exitCode).toBe(2);
    const doc = JSON.parse(r.stdout.trim().split('\n').pop() ?? '');
    expect(doc).toMatchObject({ status: 'error', reason: 'path_not_empty', code: 'invalid_params', entries: ['idea.md', 'people'] });
    expect(existsSync(join(notes, 'PG_VERSION'))).toBe(false);
  }));

  test('control: an empty folder holding only .DS_Store is accepted, and re-running init on the brain it made is too', withHome(async (home) => {
    const dir = join(home, 'brains', 'work');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.DS_Store'), '');
    const first = await runCli(['init', '--pglite', '--no-embedding', '--path', dir], home);
    expect(first.exitCode, first.stderr).toBe(0);
    expect(existsSync(join(dir, 'PG_VERSION'))).toBe(true);
    const again = await runCli(['init', '--pglite', '--no-embedding', '--path', dir], home);
    expect(again.exitCode, again.stderr).toBe(0);
  }));
});
