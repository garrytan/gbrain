/**
 * The bench's run directory (scripts/bench/shadow-seed-run-dir.ts).
 *
 * Protects: a bench run creates its run directory itself and refuses one that already exists, so its cleanup can only
 * remove what it created.
 * Regression it catches: a run that reused an existing `<run-id>-<variant>` directory (a store kept with --keep, or
 * another run's live store) and removed it when it failed.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimRunDir } from '../scripts/bench/shadow-seed-run-dir.ts';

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
