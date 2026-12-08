/**
 * The bench's run directory (scripts/bench/shadow-seed-run-dir.ts).
 *
 * Protects: a bench run creates its run directory itself and refuses one that already exists, so its cleanup can only
 * remove what it created.
 * Regression it catches: a run that reused an existing `<run-id>-<variant>` directory (a store kept with --keep, or
 * another run's live store) and removed it when it failed; a coverage resume (scripts/bench/shadow-seed-coverage.ts)
 * that another run owns and that removed that run's home when it failed.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimRunDir } from '../scripts/bench/shadow-seed-run-dir.ts';
import { takeLifecycleLock } from '../src/shadow/lifecycle-lock.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function workDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-bench-rundir-'));
  dirs.push(d);
  return d;
}

describe('bench run directory', () => {
  test('a new run directory is created with its store and shadow directories', () => {
    const runDir = join(workDir(), 'runs', 'r1-pieces');
    expect(claimRunDir(runDir)).toBe(true);
    expect(existsSync(join(runDir, 'store'))).toBe(true);
    expect(existsSync(join(runDir, 'shadow'))).toBe(true);
  });

  test('an existing run directory is refused and left as it was', () => {
    const runDir = join(workDir(), 'r1-pieces');
    mkdirSync(join(runDir, 'store'), { recursive: true });
    writeFileSync(join(runDir, 'store', 'kept'), 'a store kept by --keep');
    expect(() => claimRunDir(runDir)).toThrow(/already exists/);
    expect(existsSync(join(runDir, 'store', 'kept'))).toBe(true);
    expect(existsSync(join(runDir, 'shadow'))).toBe(false);
  });
});

describe('coverage run owner', () => {
  test('a resume of a run database another run owns is refused before it registers any cleanup, and the home stays', () => {
    const work = workDir();
    const db = 'gbrain_seedbench_cov_owned1';
    // Port 1 refuses at once: a run that got past the owner check fails at its first query and runs its cleanups.
    const admin = 'postgresql://postgres@127.0.0.1:1/postgres';
    const home = join(work, 'cov-owned1');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: `postgresql://postgres@127.0.0.1:1/${db}` }));
    writeFileSync(join(home, 'store-and-progress'), 'the owning run\'s files');
    // The owning run: this test process holds the owner lock of the database.
    const owner = takeLifecycleLock(join(work, '.owners', db), 'bench');
    expect(owner.ok).toBe(true);
    try {
      const out = join(work, 'out.json');
      const res = spawnSync(process.execPath, [join(import.meta.dir, '..', 'scripts', 'bench', 'shadow-seed-coverage.ts'), '--database-url', admin, '--work-dir', work,
        '--resume-database', db, '--resume-home', home, '--run-id', 'owned1', '--out', out], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, DATABASE_URL: '' } });
      expect(res.status).toBe(1);
      expect(existsSync(join(home, 'store-and-progress'))).toBe(true);
      expect(JSON.parse(readFileSync(out, 'utf8')).cause).toBe('run_busy');
    } finally {
      if (owner.ok) owner.release();
    }
  });
});
