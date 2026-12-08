/**
 * The run directory of one bench variant (scripts/bench/shadow-seed-synthetic.ts): `<work-dir>/<run-id>-<variant>`,
 * holding the Rust store and the shadow directory.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { takeLifecycleLock } from '../../src/shadow/lifecycle-lock.ts';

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

/**
 * Makes this process the one owner of a coverage run database (and the home bound to it) under `workDir`, or throws
 * `run_busy` and changes nothing. A run takes it before it registers any cleanup that drops the database or removes the
 * home, so a second run on the same database never removes the first one's. A dead owner's lock is taken over.
 */
export function claimRunOwner(workDir: string, database: string): () => Promise<void> {
  const lock = takeLifecycleLock(join(resolve(workDir), '.owners', database), 'bench');
  if (!lock.ok) throw Object.assign(new Error(`another benchmark run (pid ${lock.holder?.pid ?? 'unknown'}) owns ${database}; nothing was changed or removed`), { code: 'run_busy' });
  return async () => { lock.release(); };
}
