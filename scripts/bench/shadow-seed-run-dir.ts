/**
 * The run directory of one bench variant (scripts/bench/shadow-seed-synthetic.ts): `<work-dir>/<run-id>-<variant>`,
 * holding the Rust store and the shadow directory.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Creates the run directory, and its `store` and `shadow` subdirectories, as this run's own. An existing directory (a
 * store a run kept with --keep, or another run's live store) is refused and left untouched, so the run's cleanup only
 * ever removes what it created. Returns true once the directory is this run's.
 */
export function claimRunDir(runDir: string): boolean {
  mkdirSync(dirname(runDir), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(runDir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Error(`the run directory ${runDir} already exists; pick another --run-id (nothing was removed)`);
    throw e;
  }
  mkdirSync(join(runDir, 'store'), { mode: 0o700 });
  mkdirSync(join(runDir, 'shadow'), { mode: 0o700 });
  return true;
}
